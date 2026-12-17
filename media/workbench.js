const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
const pending = new Map();
const drafts = new Map();
const chosenFiles = new Set();
const surface = document.body.classList;
let showShelves = true;
const filtersForm = byId('filters');
const repoSelect = byId('repos');
const notice = byId('notice');
const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
const laneColors = ['#70b4fb', '#f3ab6b', '#70cfac', '#c3a4fa', '#ec8aac', '#d6ca68'];
let requestId = 0;
let root;
let state;
let ref = '';
let filters = {};
let commits = [];
let selectedHash;
let selectionAnchor;
const selectedCommits = new Set();
let selectedParent = 0;
let selectedDetail;
let groupFiles = true;
let view = 'history';
let loadingLog = false;
let busy = false;
let logVersion = 0;
let detailVersion = 0;
let refreshVersion = 0;
let focusConflicts = false;

function call(type, data, repository = root) {
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    vscode.postMessage({ id, type, root: repository, data });
  });
}

window.addEventListener('message', ({ data }) => {
  if (data.event === 'preferences') {
    restorePreferences(data.data);
    return;
  }
  if (data.event === 'view') {
    setView(data.view);
    return;
  }
  if (data.event === 'console') {
    if (data.root === root && view === 'console') appendConsole(data.entry);
    return;
  }
  if (data.event === 'consoleCleared') {
    if (data.root === root && view === 'console') refreshConsole().catch(report);
    return;
  }
  if (data.event === 'changed') {
    if (surface.contains('surface-change')) return refreshChangeDiff().catch(report);
    if (!data.roots.length || !root || data.roots.includes(root)) refresh(root, false, !data.roots.length).catch(report);
    return;
  }
  const request = pending.get(data.id);
  if (!request) return;
  pending.delete(data.id);
  if (data.error) request.reject(new Error(data.error));
  else request.resolve(data.result);
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, onClick) {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

let noticeTimer;

function showNotice(kind, text, duration) {
  clearTimeout(noticeTimer);
  notice.dataset.kind = kind;
  notice.firstElementChild.textContent = text;
  notice.lastElementChild.hidden = kind === 'running';
  notice.hidden = false;
  if (duration) noticeTimer = setTimeout(() => { notice.hidden = true; }, duration);
}

function report(error) {
  showNotice('error', error.message || String(error));
}

function setView(nextView) {
  view = nextView;
  closePopup(false);
  showView();
  if (view === 'console' && root) refreshConsole().catch(report);
  if (view === 'shelf' && root) refreshStashes().catch(report);
}

function appendConsole(entry) {
  const list = byId('consoleOutput');
  list.querySelector('.hint')?.remove();
  const row = element('div', 'console-entry ' + entry.kind);
  row.append(element('time', '', new Date(entry.time).toLocaleTimeString()), element('pre', '', entry.text));
  list.append(row);
  if (list.children.length > 250) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
}

async function refreshConsole() {
  const repository = root;
  const entries = await call('console');
  if (repository !== root) return;
  const list = byId('consoleOutput');
  list.replaceChildren();
  for (const entry of entries) appendConsole(entry);
  if (!entries.length) list.append(element('div', 'hint', '当前仓库还没有从工作台执行的 Git 命令。'));
}

function showView() {
  showComparisonView();
  byId('history').hidden = !state || view !== 'history';
  byId('changes').hidden = !state || view !== 'changes';
  byId('console').hidden = !state || view !== 'console';
  byId('shelf').hidden = !state || view !== 'shelf';
  byId('conflicts').hidden = !state || view !== 'conflicts';
  Object.entries({ historyTab: 'history', changesTab: 'changes', shelfTab: 'shelf', consoleTab: 'console',
    conflictsTab: 'conflicts' }).forEach(([id, name]) => {
    byId(id).setAttribute('aria-pressed', String(view === name));
  });
}

const integrationLabels = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '还原' };

function renderConflicts(files) {
  const integration = state.integration;
  const label = integrationLabels[integration] || '操作';
  const available = Boolean(integration || files.length);
  byId('conflictCount').textContent = files.length || '';
  byId('conflictsTab').hidden = !available;
  byId('conflictTitle').textContent = integration ? label + '进行中' : '解决冲突';
  byId('continueConflict').textContent = '继续' + label;
  byId('continueConflict').hidden = !integration;
  byId('skipConflict').hidden = !integration || integration === 'merge';
  byId('abortConflict').textContent = '中止' + label;
  byId('abortConflict').hidden = !integration;
  const list = byId('conflictFiles');
  const selected = new Set(selectedConflictPaths());
  list.replaceChildren(...files.map(file => {
    const item = element('option', 'conflict-file', file.path);
    item.value = file.path;
    item.selected = selected.has(file.path);
    item.title = file.path;
    return item;
  }));
  if (list.selectedIndex < 0 && list.options.length) list.selectedIndex = 0;
  renderConflictFile();
}

function selectedConflictPaths() {
  return Array.from(byId('conflictFiles').selectedOptions, option => option.value);
}

function renderConflictFile() {
  const integration = state.integration;
  const count = byId('conflictFiles').length;
  const selected = selectedConflictPaths();
  byId('manualConflict').parentElement.hidden = count === 0;
  byId('acceptLocal').textContent = integration ? '接受我的版本' : '接受当前侧';
  byId('acceptIncoming').textContent = integration ? '接受对方版本' : '接受传入侧';
  byId('conflictFile').textContent = selected.length > 1 ? '已选 ' + selected.length + ' 个文件'
    : selected[0] || (count ? '请选择冲突文件' : '没有未解决的冲突');
  byId('conflictHint').textContent = count
    ? integration === 'rebase' ? '我的版本来自正在重放的提交，对方版本来自变基目标及已重放的提交。'
      : integration === 'merge' ? '我的版本来自当前分支，对方版本来自正在合并的分支。'
        : '选择保留的一侧，或手动编辑结果。'
    : '可继续' + integrationLabels[integration] + '，或中止当前操作。';
  syncConflictButtons(count);
}

function syncConflictButtons(count) {
  const selected = selectedConflictPaths().length;
  byId('conflictFiles').disabled = busy;
  byId('continueConflict').disabled = busy || count > 0;
  byId('skipConflict').disabled = busy;
  byId('abortConflict').disabled = busy;
  byId('manualConflict').disabled = busy || selected !== 1;
  for (const id of ['acceptLocal', 'acceptIncoming', 'markResolved']) {
    byId(id).disabled = busy || !selected;
  }
}

function updateRepositoryList(scan, nextRoot) {
  const repository = scan.repositories.find(item => item.root === nextRoot) ||
    scan.repositories.find(item => item.root === scan.active) || scan.repositories[0];
  const previousRoot = root;
  root = repository?.root;
  repoSelect.replaceChildren(...scan.repositories.map(item => {
    const option = element('option', '', item.name);
    option.value = item.root;
    option.title = item.root;
    return option;
  }));
  repoSelect.value = root || '';
  repoSelect.disabled = busy || !root;
  if (previousRoot !== root) {
    notice.hidden = true;
    closePopup(false);
    clearComparison();
    if (previousRoot) drafts.set(previousRoot, byId('message').value);
    chosenFiles.clear();
    byId('amendCommit').checked = false;
    ref = '';
    anchorHash = '';
    selectedRefId = 'HEAD';
    myBranches = new Set();
    filters = {};
    filtersForm.reset();
    selectedHash = undefined;
    selectedCommits.clear();
    selectionAnchor = undefined;
    byId('batchTools').hidden = true;
    commits = [];
    logLayout = undefined;
    loadingLog = false;
    selectedParent = 0;
    byId('refSearch').value = '';
    byId('message').value = drafts.get(root) || '';
    byId('commits').replaceChildren();
    renderDetail();
    byId('conflictFiles').replaceChildren();
    byId('conflictsTab').hidden = true;
    if (view === 'conflicts') view = 'history';
    state = undefined;
    ++logVersion;
    ++detailVersion;
  }
  const empty = byId('empty');
  empty.hidden = Boolean(root);
  empty.textContent = '打开包含 Git 仓库的工作区，即可在这里查看提交和改动。';
  if (!root || !state) byId('head').textContent = '';
  if (!root) byId('changeCount').textContent = '';
  showView();
  syncButtons();
}

async function refresh(nextRoot = root, force = true, scanFolders = true) {
  const version = ++refreshVersion;
  if (scanFolders) {
    const scan = await call('scan');
    if (version !== refreshVersion) return;
    updateRepositoryList(scan, nextRoot);
    if (!root) return;
  }
  const nextState = await call('status', { force });
  if (version !== refreshVersion) return;
  const historyChanged = force || !state || nextState.headHash !== state.headHash ||
    nextState.head !== state.head || JSON.stringify(nextState.refs) !== JSON.stringify(state.refs);
  const hadConflicts = state?.unstaged.some(file => file.status === 'U');
  state = nextState;
  const conflicts = state.unstaged.filter(file => file.status === 'U');
  renderConflicts(conflicts);
  if ((conflicts.length && !hadConflicts) || (focusConflicts && (state.integration || conflicts.length))) {
    view = 'conflicts';
    closePopup(false);
  } else if (!conflicts.length && !state.integration && view === 'conflicts') {
    view = surface.contains('surface-sidebar') ? 'changes' : 'history';
  }
  focusConflicts = false;
  if (ref !== 'HEAD' && !state.refs.some(item => item.id === ref)) ref = '';
  if (selectedRefId && selectedRefId !== 'HEAD' && !state.refs.some(item => item.id === selectedRefId)) selectedRefId = 'HEAD';
  byId('head').textContent = state.head === 'HEAD' ? '分离 HEAD' : state.head;
  byId('head').title = byId('head').textContent;
  const hasHistory = !surface.contains('surface-sidebar');
  if (hasHistory && historyChanged && branchOptions.mine) {
    refreshMyBranches().then(() => {
      if (version === refreshVersion) renderRefs();
    }).catch(report);
  }
  if (hasHistory && historyChanged) {
    renderRefs();
    renderRefFilter();
  }
  if (!surface.contains('surface-dock')) renderChanges();
  else syncButtons();
  showView();
  if (view === 'console') await refreshConsole();
  if (view === 'shelf') await refreshStashes();
  if (hasHistory && historyChanged && version === refreshVersion) {
    await loadLog({ preserve: commits.length > 0 });
  }
}

function syncButtons() {
  document.querySelectorAll('[data-action]').forEach(node => {
    const action = node.dataset.action;
    node.disabled = busy || !state ||
      (action === 'stage' && !state.unstaged.length) || (action === 'unstage' && !state.staged.length);
  });
  for (const node of document.querySelectorAll('.tool-button')) node.sync();
  syncConflictButtons(state?.unstaged.filter(file => file.status === 'U').length || 0);
  const amend = byId('amendCommit');
  amend.disabled = busy || !state || (state.head !== 'HEAD' && !state.refs.some(item => item.type === 'heads' && item.name === state.head));
  for (const submit of byId('commitForm').querySelectorAll('button[type="submit"]')) {
    submit.disabled = busy || Boolean(state?.integration) ||
      (!state?.staged.length && !(amend.checked && !amend.disabled));
  }
  byId('shelveSelected').disabled = busy || !state || ![...state.staged, ...state.unstaged].some(file =>
    file.status !== '?' && file.status !== 'U' && chosenFiles.has(file.path));
  byId('stageSelected').disabled = busy || !state?.unstaged.some(file => chosenFiles.has(file.path));
  byId('stashAll').disabled = busy || !state || (!state.staged.length && !state.unstaged.length);
  for (const group of byId('changeLists').children) {
    const groupCheckbox = group.querySelector('.choose-group');
    if (!groupCheckbox) continue;
    const files = [...group.querySelectorAll('.choose-file')];
    const selected = files.filter(file => chosenFiles.has(file.dataset.path)).length;
    groupCheckbox.checked = selected === files.length;
    groupCheckbox.indeterminate = selected > 0 && selected < files.length;
    groupCheckbox.disabled = busy;
    for (const file of files) {
      file.checked = chosenFiles.has(file.dataset.path);
      file.disabled = busy;
    }
  }
  repoSelect.disabled = busy || !root;
  byId('refresh').disabled = busy;
}

function renderRefs() {
  renderBranchTree();
  syncButtons();
}

const logRowHeight = 34;
let logLayout;

async function loadLog({ append = false, resetScroll = false, targetHash, preserve = false } = {}) {
  if (!root || (append && loadingLog)) return;
  const version = ++logVersion;
  loadingLog = true;
  byId('logScroll').setAttribute('aria-busy', 'true');
  byId('loadMore').disabled = true;
  try {
    const { head, headHash } = state ?? {};
    const browsingOtherBranch = head && head !== 'HEAD' && /^refs\/(heads|remotes)\//.test(ref) && ref !== 'refs/heads/' + head;
    const scroll = byId('logScroll');
    const firstVisible = Math.floor(scroll.scrollTop / logRowHeight);
    const anchor = preserve && scroll.scrollTop ? commits[firstVisible]?.hash : undefined;
    const topGap = scroll.scrollTop - firstVisible * logRowHeight;
    const previousLength = preserve ? commits.length : 0;
    const keepHash = preserve && commits.some(commit => commit.hash === selectedHash) ? selectedHash : undefined;
    let seek = targetHash;
    const loaded = append ? commits.slice() : [];
    let page;
    do {
      const limit = seek ? 2500 : Math.max(100, Math.min(2500, previousLength - loaded.length));
      page = await call('log', {
        limit,
        ...filters, ...graphOptions, ref, anchor: anchorHash, offset: loaded.length,
        currentBranchHead: browsingOtherBranch ? headHash : undefined
      });
      if (version !== logVersion) return;
      loaded.push(...page.commits);
      if (page.hasMore && keepHash && !seek && loaded.length >= previousLength && !loaded.some(commit => commit.hash === keepHash)) {
        // An amend or rebase may have removed the old selection from history entirely.
        if (await call('reachable', { hash: keepHash, ref: anchorHash || ref })) seek = keepHash;
        if (version !== logVersion) return;
      }
    } while (page.hasMore && (loaded.length < previousLength || (seek && !page.commits.some(commit => commit.hash === seek))));
    if (seek) {
      const targetIndex = loaded.findIndex(commit => commit.hash === seek);
      const pageEnd = Math.ceil((targetIndex + 1) / 100) * 100;
      if (pageEnd && pageEnd < loaded.length) {
        loaded.length = pageEnd;
        page.hasMore = true;
      }
    }
    commits = loaded;
    const nextHash = commits.find(commit => commit.hash === (targetHash || selectedHash))?.hash || commits[0]?.hash;
    if (resetScroll) byId('logScroll').scrollTop = 0;
    byId('loadMore').hidden = !page.hasMore;
    const anchorIndex = anchor ? commits.findIndex(commit => commit.hash === anchor) : -1;
    renderLog(anchorIndex < 0 ? undefined : anchorIndex * logRowHeight + topGap);
    if (append || targetHash) return true;
    if (preserve && selectedCommits.size > 1) {
      const visible = new Set(commits.map(commit => commit.hash));
      for (const hash of selectedCommits) if (!visible.has(hash)) selectedCommits.delete(hash);
    }
    await selectCommit(nextHash, nextHash === selectedHash ? selectedParent : 0, preserve && selectedCommits.has(nextHash));
  } finally {
    if (version === logVersion) {
      loadingLog = false;
      byId('loadMore').disabled = false;
      byId('logScroll').setAttribute('aria-busy', 'false');
    }
  }
}

function renderLog(scrollTop) {
  const list = byId('commits');
  const filtered = graphOptions.firstParent || graphOptions.noMerges ||
    filters.query || filters.author || filters.path || filters.since || filters.until;
  const { rows, width } = layoutGraph(commits, !filtered && !byId('loadMore').hidden);
  const graphWidth = Math.max(48, width * 10 + 14);
  const scroll = byId('logScroll');
  scroll.style.setProperty('--graph-width', graphWidth + 'px');
  for (const key of ['author', 'date', 'hash']) scroll.classList.toggle('hide-' + key, !displayOptions[key]);
  byId('history').classList.toggle('hide-commit-details', !displayOptions.details);
  const labels = new Map();
  for (const item of displayOptions.refs ? state.refs : []) {
    if (!labels.has(item.target)) labels.set(item.target, []);
    labels.get(item.target).push(item);
  }
  logLayout = { rows, graphWidth, labels };
  list.style.height = commits.length ? commits.length * logRowHeight + 'px' : '';
  list.replaceChildren();
  if (!commits.length) list.append(element('div', 'hint', '没有符合条件的提交。'));
  if (scrollTop !== undefined) scroll.scrollTop = scrollTop;
  renderVisibleRows();
}

function renderVisibleRows() {
  if (!logLayout || !commits.length) return;
  const { rows, graphWidth, labels } = logLayout;
  const scroll = byId('logScroll');
  const list = byId('commits');
  const first = Math.max(0, Math.floor(scroll.scrollTop / logRowHeight) - 10);
  const end = Math.min(commits.length, Math.ceil((scroll.scrollTop + scroll.clientHeight) / logRowHeight) + 10);
  for (const row of [...list.children]) {
    if (Number(row.dataset.index) < first || Number(row.dataset.index) >= end) row.remove();
  }
  let existing = list.firstElementChild;
  for (let index = first; index < end; index++) {
    if (existing && Number(existing.dataset.index) === index) {
      existing = existing.nextElementSibling;
      continue;
    }
    const commit = commits[index];
    const row = button('', 'log-columns commit-row', event => chooseLogRow(commit.hash, event).catch(report));
    row.dataset.hash = commit.hash;
    wireCommitMenu(row, commit, () => {
      if (selectedHash !== commit.hash) selectCommit(commit.hash).catch(report);
    });
    row.setAttribute('aria-pressed', String(selectedCommits.has(commit.hash)));
    const graph = drawGraph(rows[index], graphWidth);
    const subject = element('span', 'subject', commit.subject || '（无提交说明）');
    subject.title = commit.subject;
    if (typeof commit.inCurrentBranch === 'boolean') {
      const membership = (commit.inCurrentBranch ? '已包含在当前分支 ' : '尚未包含在当前分支 ') + state.head;
      row.classList.toggle('in-current-branch', commit.inCurrentBranch);
      row.setAttribute('aria-description', membership);
      subject.title = subject.textContent + '\n' + membership;
    }
    for (const item of labels.get(commit.hash) || []) {
      const chip = element('span', 'chip ' + item.type, item.name);
      chip.title = item.name;
      subject.append(chip);
    }
    const author = element('span', 'metadata', commit.author);
    author.title = commit.author;
    author.classList.add('author-column');
    const date = element('time', 'metadata', formatDate(commit.date));
    date.dateTime = commit.date;
    date.classList.add('date-column');
    const hash = element('code', 'metadata', commit.hash.slice(0, 8));
    hash.title = commit.hash;
    hash.classList.add('hash-column');
    row.append(graph, subject, author, date, hash);
    row.dataset.index = index;
    row.style.top = index * logRowHeight + 'px';
    list.insertBefore(row, existing);
  }
}

function revealLogRow(hash, center = true) {
  const index = commits.findIndex(commit => commit.hash === hash);
  if (index < 0) return;
  const scroll = byId('logScroll');
  const height = scroll.clientHeight - byId('logHeader').offsetHeight;
  const top = index * logRowHeight;
  if (center) scroll.scrollTop = Math.max(0, top - (height - logRowHeight) / 2);
  else if (top < scroll.scrollTop) scroll.scrollTop = top;
  else if (top + logRowHeight > scroll.scrollTop + height) scroll.scrollTop = top + logRowHeight - height;
  renderVisibleRows();
  byId('commits').querySelector('[data-hash="' + hash + '"]')?.focus({ preventScroll: true });
}

byId('logScroll').addEventListener('scroll', renderVisibleRows);
new ResizeObserver(renderVisibleRows).observe(byId('logScroll'));

function drawGraph(row, width) {
  const height = 34;
  const scale = window.devicePixelRatio || 1;
  const canvas = element('canvas', 'graph');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.setAttribute('aria-hidden', 'true');
  const context = canvas.getContext('2d');
  context.scale(scale, scale);
  const x = column => 10 + column * 10;
  const middle = height / 2;
  const color = index => laneColors[index % laneColors.length];
  const line = (from, start, to, end, tint) => {
    context.beginPath();
    context.strokeStyle = color(tint);
    context.lineWidth = 1.5;
    context.moveTo(x(from), start);
    if (from === to) context.lineTo(x(to), end);
    else context.bezierCurveTo(x(from), (start + end) / 2, x(to), (start + end) / 2, x(to), end);
    context.stroke();
  };
  for (const lane of row.through) line(lane.column, 0, lane.column, height, lane.color);
  if (row.incoming) line(row.column, 0, row.column, middle, row.color);
  for (const edge of row.edges) line(row.column, middle, edge.column, edge.up ? 0 : height, edge.color);
  context.beginPath();
  context.fillStyle = color(row.color);
  context.arc(x(row.column), middle, 3.4, 0, 2 * Math.PI);
  context.fill();
  if (!row.arrows.length) return canvas;
  const graph = element('span', 'graph-arrows');
  graph.append(canvas);
  for (const arrow of row.arrows) {
    const jump = element('span', 'graph-jump');
    jump.style.left = x(arrow.column) - 5 + 'px';
    jump.style.color = color(arrow.color);
    jump.classList.toggle('up', arrow.up);
    jump.title = (arrow.up ? '跳转到子提交 ' : '跳转到父提交 ') + arrow.target.slice(0, 8);
    jump.addEventListener('click', event => {
      event.stopPropagation();
      focusGraphCommit(arrow.target).catch(report);
    });
    graph.append(jump);
  }
  return graph;
}

async function focusGraphCommit(hash) {
  if (!commits.some(commit => commit.hash === hash)) {
    const loaded = await loadLog({ append: true, targetHash: hash });
    if (!loaded) return;
  }
  if (!commits.some(commit => commit.hash === hash)) throw new Error('当前历史中找不到该提交。');
  revealLogRow(hash);
  await selectCommit(hash);
}

async function chooseLogRow(hash, event) {
  const anchorIndex = event.shiftKey ? commits.findIndex(commit => commit.hash === selectionAnchor) : -1;
  if (anchorIndex >= 0) {
    const index = commits.findIndex(commit => commit.hash === hash);
    if (!event.ctrlKey && !event.metaKey) selectedCommits.clear();
    for (const commit of commits.slice(Math.min(index, anchorIndex), Math.max(index, anchorIndex) + 1)) {
      selectedCommits.add(commit.hash);
    }
  } else if (event.ctrlKey || event.metaKey) {
    if (selectedCommits.has(hash) && selectedCommits.size > 1) {
      selectedCommits.delete(hash);
      hash = [...selectedCommits].at(-1);
    }
    selectionAnchor = hash;
  } else return selectCommit(hash);
  return selectCommit(hash, 0, true);
}

async function selectCommit(hash, parentIndex = 0, keepSelection = false) {
  const version = ++detailVersion;
  if (!keepSelection) {
    selectedCommits.clear();
    selectionAnchor = hash;
  }
  if (hash) selectedCommits.add(hash);
  selectedHash = hash;
  selectedParent = parentIndex;
  for (const row of byId('commits').querySelectorAll('[data-hash]')) {
    row.setAttribute('aria-pressed', String(selectedCommits.has(row.dataset.hash)));
  }
  renderBatchTools();
  renderDetail(undefined, Boolean(hash));
  if (!hash) return;
  const detail = await call('detail', { hash, parentIndex }).catch(error => {
    if (version === detailVersion) {
      renderDetail();
      report(error);
    }
  });
  if (detail && version === detailVersion) renderDetail(detail);
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : dateFormat.format(date);
}

function renderDetail(detail, loading = false) {
  selectedDetail = detail;
  syncButtons();
  const info = byId('commitInfo');
  const parents = byId('parents');
  byId('fileTitle').textContent = detail ? '变更文件 · ' + detail.files.length : '变更文件';
  parents.hidden = !detail || detail.parents.length < 2;
  info.replaceChildren();
  renderCommitFiles();
  if (!detail) {
    info.append(element('div', 'hint', loading ? '正在读取提交…' : '选择一个提交查看详情。'));
    return;
  }
  parents.replaceChildren(...detail.parents.map((parent, index) => {
    const option = element('option', '', '父提交 ' + (index + 1) + ' · ' + parent.slice(0, 8));
    option.value = index;
    return option;
  }));
  parents.value = detail.parentIndex;
  const actions = element('div', 'detail-actions');
  const revision = { hash: detail.hash, parentIndex: detail.parentIndex };
  if (selectedCommits.size === 1) actions.append(
    button('复制哈希', '', () => call('copy', revision).catch(report)),
    actionButton('从此处建分支', 'branch', revision),
    actionButton('拣选', 'cherryPick', revision),
    actionButton('还原', 'revert', revision)
  );
  const metadata = element('div', 'byline', [detail.author, detail.email, new Date(detail.date).toLocaleString(), detail.hash.slice(0, 8)].filter(Boolean).join(' · '));
  metadata.title = detail.hash;
  info.append(element('div', 'panel-title', '提交详情'), metadata, element('pre', 'message', detail.message || '（无提交说明）'), actions);
  syncButtons();
}

function renderCommitFiles() {
  const files = byId('commitFiles');
  const toggle = byId('groupFiles');
  files.replaceChildren();
  toggle.disabled = !selectedDetail?.files.length;
  toggle.setAttribute('aria-pressed', String(groupFiles));
  if (!selectedDetail) return;
  const { hash, parentIndex, files: changes } = selectedDetail;
  if (!changes.length) {
    files.append(element('div', 'hint', '相对这个父提交没有文件改动。'));
    return;
  }
  const revision = { hash, parentIndex };
  const directories = new Map();
  for (const file of changes) {
    const separator = file.path.lastIndexOf('/');
    if (!groupFiles || separator === -1) {
      files.append(fileRow(file, revision));
      continue;
    }
    const name = file.path.slice(0, separator);
    if (!directories.has(name)) {
      const directory = element('details', 'file-group');
      directory.open = true;
      directory.append(element('summary', '', name));
      files.append(directory);
      directories.set(name, directory);
    }
    directories.get(name).append(fileRow(file, revision, undefined, file.path.slice(separator + 1)));
  }
}

function fileRow(file, data, action, basename = file.path, openType = data.snapshot ? 'stashDiff' : 'diff') {
  const row = element('div', 'file-row');
  const name = file.previous ? file.previous + ' → ' + file.path : file.path;
  const target = button('', 'file', () => call(openType, { ...data, path: file.path }).catch(report));
  const marker = element('span', 'file-status status-' + file.status, file.status);
  marker.title = { A: '新增', D: '删除', M: '修改', R: '重命名', T: '类型变更', U: '冲突', '?': '未跟踪' }[file.status] || file.status;
  target.title = file.status === 'U' ? '在编辑器中打开 ' + name : '打开差异 · ' + name;
  target.setAttribute('aria-label', target.title);
  const separator = file.path.lastIndexOf('/');
  const filename = action ? file.path.slice(separator + 1) : file.previous ? name : basename;
  target.append(marker, element('span', 'file-name', filename));
  if (action) {
    const directory = separator === -1 ? repoSelect.selectedOptions[0]?.textContent : file.path.slice(0, separator);
    target.append(element('span', 'file-directory', directory));
  }
  row.append(target);
  if (data.hash && !data.snapshot) {
    const history = button('历史', 'history-file', () => call('openHistory', { ...data, path: file.path }).catch(report));
    history.title = '查看文件提交历史 · ' + file.path;
    row.append(history);
  }
  if (action) {
    target.setAttribute('aria-haspopup', 'menu');
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      showChangeFileMenu(file, data, action, target, { x: event.clientX, y: event.clientY });
    });
    row.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      showChangeFileMenu(file, data, action, target);
    });
    const choose = element('input', 'choose-file');
    choose.type = 'checkbox';
    choose.dataset.path = file.path;
    choose.checked = chosenFiles.has(file.path);
    choose.setAttribute('aria-label', '选择 ' + file.path);
    choose.addEventListener('change', () => {
      if (choose.checked) chosenFiles.add(file.path);
      else chosenFiles.delete(file.path);
      syncButtons();
    });
    row.prepend(choose);
    row.append(actionButton(action === 'stage' ? '暂存' : '取消暂存', action, { path: file.path }));
  }
  return row;
}

function showChangeFileMenu(file, data, action, target, position) {
  const repository = root;
  const selection = { ...data, path: file.path };
  const conflict = file.status === 'U';
  const untracked = file.status === '?';
  const canRollback = !data.staged && ['M', 'D', 'T'].includes(file.status);
  const workingStatus = state.unstaged.find(item => item.path === file.path)?.status ?? file.status;
  const canOpen = workingStatus !== 'D';
  const integration = state.integration;
  const request = (label, type) => ({ label, run: () => call(type, selection, repository) });
  const operation = (label, name, args = selection) => ({
    label, enabled: !busy, run: () => operate(name, args, repository)
  });
  const items = [
    ...(conflict ? [
      request('打开合并编辑器', 'openConflict'),
      operation(integration ? '接受我的版本…' : '接受当前侧…', 'acceptLocal'),
      operation(integration ? '接受对方版本…' : '接受传入侧…', 'acceptIncoming')
    ] : [request('显示原生差异', 'diff'),
      { label: '按行勾选或回滚…', run: () => call('diff', { ...selection, lines: true }, repository) },
      { label: '在新窗口中显示差异', run: () => call('diff', { ...selection, newWindow: true }, repository) },
      request('比较 HEAD、暂存区和工作区', 'compareChangeVersions')]),
    ...(canOpen && !conflict ? [request('在编辑器中打开', 'openChangeFile')] : []),
    null,
    operation(action === 'stage' ? '暂存' : '取消暂存', action),
    ...(untracked ? [operation('仅暂存空文件', 'stageEmpty'), operation('添加到 .gitignore', 'ignoreChange')] : []),
    ...(!conflict ? [operation('将文件保存到 Git Stash…', 'stashChange')] : []),
    ...(!untracked && !conflict ? [operation('搁置文件改动', 'shelve', { paths: [file.path] })] : []),
    ...(canRollback ? [operation('回滚未暂存改动…', 'rollbackChange')] : []),
    ...(canOpen ? [operation('删除文件…', 'deleteChange')] : []),
    null,
    ...(!conflict ? [request('导出补丁…', 'exportChangePatch'), request('复制补丁', 'copyChangePatch')] : []),
    ...(!untracked && !conflict ? [request('查看文件提交历史', 'openHistory')] : []),
    ...(canOpen && !untracked ? [request('查看文件时间线', 'changeFileTimeline')] : []),
    request('复制仓库相对路径', 'copyChangePath')
  ];
  openPopup(items, target, position);
}

function actionButton(label, action, data) {
  const node = button(label, '', () => operate(action, data));
  node.dataset.action = action;
  return node;
}

function renderChanges() {
  const paths = new Set([...state.staged, ...state.unstaged].map(file => file.path));
  for (const file of chosenFiles) {
    if (!paths.has(file)) chosenFiles.delete(file);
  }
  byId('changeCount').textContent = paths.size;
  const list = byId('changeLists');
  if (popupTrigger && list.contains(popupTrigger)) closePopup(false);
  const collapsed = new Set([...list.querySelectorAll('.change-group-toggle[aria-expanded="false"]')]
    .map(toggle => toggle.getAttribute('aria-controls')));
  list.replaceChildren();
  const conflicts = state.unstaged.filter(file => file.status === 'U');
  if (conflicts.length || state.integration) {
    const resolution = button(conflicts.length ? (integrationLabels[state.integration] || '') + '冲突 · ' + conflicts.length + ' 个文件' : '继续处理 Git 操作',
      'change-conflicts-link', () => setView('conflicts'));
    list.append(resolution);
  }
  const groups = [
    ['tracked', '更改', 'stage', state.unstaged.filter(file => file.status !== '?' && file.status !== 'U')],
    ['untracked', '未进行版本管理的文件', 'stage', state.unstaged.filter(file => file.status === '?')],
    ['staged', '已暂存', 'unstage', state.staged]
  ];
  for (const [key, label, action, files] of groups) {
    if (!files.length) continue;
    const group = element('div', 'change-group');
    const heading = element('div', 'panel-title change-group-heading');
    const rows = element('div', 'change-group-files');
    rows.id = key + 'ChangeFiles';
    rows.hidden = collapsed.has(rows.id);
    const toggle = button(label, 'change-group-toggle', () => {
      rows.hidden = !rows.hidden;
      toggle.setAttribute('aria-expanded', String(!rows.hidden));
    });
    toggle.append(element('span', 'change-group-count', files.length + ' 个文件'));
    toggle.setAttribute('aria-controls', rows.id);
    toggle.setAttribute('aria-expanded', String(!rows.hidden));
    const choose = element('input', 'choose-group');
    choose.type = 'checkbox';
    choose.setAttribute('aria-label', '选择全部' + label);
    const groupPaths = files.map(file => file.path);
    choose.addEventListener('change', () => {
      for (const path of groupPaths) {
        if (choose.checked) chosenFiles.add(path);
        else chosenFiles.delete(path);
      }
      syncButtons();
    });
    const bulk = actionButton(action === 'stage' ? '全部暂存' : '全部取消暂存', action, { paths: groupPaths });
    bulk.setAttribute('aria-label', bulk.textContent + ' · ' + label);
    heading.append(choose, toggle, bulk);
    rows.append(...files.map(file => fileRow(file, { staged: key === 'staged' }, action)));
    group.append(heading, rows);
    list.append(group);
  }
  if (!paths.size && !state.integration) list.append(element('div', 'hint', '没有工作区改动。'));
  syncButtons();
}

async function refreshStashes() {
  const repository = root;
  const entries = await call('stashes');
  if (repository !== root || view !== 'shelf') return;
  const list = byId('stashList');
  const previouslyOpen = new Set([...list.querySelectorAll('details[open]')].map(node => node.dataset.hash));
  const items = entries.filter(entry => entry.shelf === showShelves);
  list.replaceChildren();
  if (!items.length) {
    list.append(element('div', 'hint', showShelves ? '没有搁置的改动。' : '没有 Git Stash。'));
    return;
  }
  for (const item of items) {
    const details = element('details', 'stash-entry');
    details.dataset.hash = item.hash;
    const summary = element('summary', '', item.name);
    summary.title = item.name + ' · ' + new Date(item.date).toLocaleString();
    const actions = element('div', 'stash-actions');
    actions.append(actionButton('恢复', 'applyStash', { hash: item.hash }), actionButton('删除', 'dropStash', { hash: item.hash }));
    const files = element('div', 'stash-files');
    details.append(summary, actions, files);
    list.append(details);
    details.addEventListener('toggle', async () => {
      if (!details.open || files.hasChildNodes()) return;
      try {
        const changes = await call('stashFiles', { hash: item.hash }, repository);
        files.append(...changes.map(file => fileRow(file, { hash: item.hash, snapshot: true })));
      } catch (error) {
        report(error);
      }
    });
    details.open = previouslyOpen.has(item.hash);
  }
  syncButtons();
}

function setShelfFilter(shelves) {
  showShelves = shelves;
  byId('shelfListButton').setAttribute('aria-pressed', String(shelves));
  byId('stashListButton').setAttribute('aria-pressed', String(!shelves));
  refreshStashes().catch(report);
}

const operationLabels = {
  interactiveRebase: '交互式变基',
  fetch: '获取', fetchAll: '获取所有远程', fetchRef: '获取分支', pull: '拉取', pullRef: '拉取',
  pullRefRebase: '拉取并变基', push: '推送', pushRef: '推送分支', updateRef: '更新分支',
  merge: '合并', rebase: '变基', checkoutRebase: '切换并变基', switch: '切换分支或标签',
  branch: '创建分支', branchFromCommit: '创建分支', rename: '重命名分支', delete: '删除引用',
  worktree: '创建工作树', index: '构建提交图索引', checkoutCommit: '检出提交', tagCommit: '创建标签',
  cherryPick: '拣选提交', revert: '还原提交', reset: '重置分支', undo: '撤销提交', reword: '修改提交说明',
  stage: '暂存', unstage: '取消暂存', stageEmpty: '暂存空文件', ignoreChange: '添加到 .gitignore',
  rollbackChange: '回滚改动', deleteChange: '删除文件', shelve: '搁置改动', stash: '保存 Stash',
  stashChange: '保存文件到 Stash', applyStash: '恢复快照', dropStash: '删除快照',
  acceptLocal: '接受本地版本', acceptIncoming: '接受传入版本', markResolved: '标记冲突已解决',
  conflictContinue: '继续操作', conflictSkip: '跳过提交', conflictAbort: '中止操作'
};

async function operate(action, data = {}, operationRoot = root) {
  if (busy || operationRoot !== root) return;
  busy = true;
  const label = ['push', 'pushRef'].includes(action) && !data.token ? '准备推送预览'
    : action === 'commit' ? (data.push ? '提交并推送' : data.amend ? '修正提交' : '提交')
    : operationLabels[action] || 'Git 操作';
  const target = data.ref && data.ref !== 'HEAD' && !['fetchAll', 'index', 'push', 'pull', 'fetch'].includes(action)
    ? ' · ' + data.ref.replace(/^refs\/(heads|remotes|tags)\//, '') : '';
  showNotice('running', '正在' + label + target + '…');
  syncButtons();
  try {
    const result = await call('operation', { action, ...data }, operationRoot);
    if (action === 'commit' && result?.committed) {
      drafts.delete(operationRoot);
      if (root === operationRoot) {
        if (byId('message').value === data.message) byId('message').value = '';
        byId('amendCommit').checked = false;
      }
    }
    if (root !== operationRoot) return;
    if (result?.pushPreview) {
      notice.hidden = true;
      showPushPreview(operationRoot, result.pushPreview, result.committed);
    } else if (result?.conflicts) {
      focusConflicts = true;
      showNotice('warning', label + '出现冲突，请在「冲突处理」中解决。');
    } else if (result?.pushError) {
      showNotice('error', '提交成功，推送失败。\n' + result.pushError);
    } else if (result?.warning) {
      if (result.stopped) focusConflicts = true;
      showNotice('warning', result.warning);
    } else if (result?.cancelled) {
      showNotice('info', '已取消' + label, 1800);
    } else {
      showNotice('success', label + '成功' + target, 3500);
    }
  } catch (error) {
    if (root === operationRoot) showNotice('error', (data.afterCommit ? '提交成功，' : '') + label + '失败' + target + '\n' + error.message);
  } finally {
    busy = false;
    syncButtons();
  }
}

byId('refresh').addEventListener('click', () => { notice.hidden = true; refresh().catch(report); });
notice.lastElementChild.addEventListener('click', () => { notice.hidden = true; });
repoSelect.addEventListener('change', () => refresh(repoSelect.value).catch(report));
byId('refSearch').addEventListener('input', renderRefs);
byId('historyTab').addEventListener('click', () => setView('history'));
byId('changesTab').addEventListener('click', () => setView('changes'));
byId('conflictsTab').addEventListener('click', () => setView('conflicts'));
byId('conflictFiles').addEventListener('change', renderConflictFile);
const openSelectedConflict = () => {
  const selected = selectedConflictPaths();
  if (!busy && selected.length === 1) call('openConflict', { path: selected[0] }).catch(report);
};
byId('conflictFiles').addEventListener('dblclick', openSelectedConflict);
byId('manualConflict').addEventListener('click', openSelectedConflict);
for (const id of ['acceptLocal', 'acceptIncoming', 'markResolved']) {
  byId(id).addEventListener('click', () => operate(id, { paths: selectedConflictPaths() }));
}
for (const [id, action] of Object.entries({
  continueConflict: 'conflictContinue', skipConflict: 'conflictSkip', abortConflict: 'conflictAbort'
})) {
  byId(id).addEventListener('click', () => operate(action, { integration: state.integration }));
}
byId('consoleTab').addEventListener('click', () => setView('console'));
byId('shelfTab').addEventListener('click', () => setView('shelf'));
byId('shelfListButton').addEventListener('click', () => setShelfFilter(true));
byId('stashListButton').addEventListener('click', () => setShelfFilter(false));
byId('openDock').addEventListener('click', () => call('openDock').catch(report));
byId('stageSelected').addEventListener('click', () => operate('stage', { paths: [...chosenFiles] }));
byId('shelveSelected').addEventListener('click', () => operate('shelve', { paths: [...chosenFiles] }));
byId('stashAll').addEventListener('click', () => operate('stash'));
byId('amendCommit').addEventListener('change', syncButtons);
byId('clearConsole').addEventListener('click', async () => {
  try {
    await call('clearConsole');
    await refreshConsole();
  } catch (error) {
    report(error);
  }
});
byId('groupFiles').addEventListener('click', () => {
  groupFiles = !groupFiles;
  savePreferences({ groupFiles });
  renderCommitFiles();
});
byId('loadMore').addEventListener('click', () => loadLog({ append: true }).catch(report));
byId('parents').addEventListener('change', event => selectCommit(selectedHash, Number(event.target.value), true).catch(report));
byId('commitForm').addEventListener('submit', event => {
  event.preventDefault();
  operate('commit', { message: byId('message').value, amend: byId('amendCommit').checked,
    push: event.submitter?.value === 'push' });
});
filtersForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = Object.fromEntries([...new FormData(filtersForm)].map(([key, value]) => [key, value.trim()]));
  const regex = byId('regexSearch').getAttribute('aria-pressed') === 'true';
  const matchCase = byId('caseSearch').getAttribute('aria-pressed') === 'true';
  byId('dateFilter').textContent = fields.since || fields.until ? '日期范围' : '日期';
  if (!regex && /^[0-9a-f]{7,64}$/i.test(fields.query)) {
    try {
      if (await jumpTo(fields.query, true)) return;
    } catch (error) {
      report(error);
      return;
    }
  }
  anchorHash = '';
  filters = { ...fields, regex, matchCase };
  loadLog({ resetScroll: true }).catch(report);
});
filtersForm.addEventListener('reset', () => {
  if (!Object.keys(filters).length && !anchorHash) return;
  filters = {};
  anchorHash = '';
  byId('dateFilter').textContent = '日期';
  queueMicrotask(() => {
    byId('branchFilter').value = ref;
    loadLog({ resetScroll: true }).catch(report);
  });
});
byId('commits').addEventListener('keydown', event => {
  const hash = event.target.dataset.hash;
  if (!hash) return;
  let next;
  if (event.key === 'ArrowDown') next = commits[Number(event.target.dataset.index) + 1]?.hash;
  if (event.key === 'ArrowUp') next = commits[Number(event.target.dataset.index) - 1]?.hash;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const commit = commits.find(item => item.hash === hash);
    const related = event.key === 'ArrowLeft'
      ? commit.parents.find(parent => commits.some(item => item.hash === parent))
      : commits.find(item => item.parents.includes(hash))?.hash;
    next = related;
  }
  if (!next) return;
  event.preventDefault();
  revealLogRow(next, false);
  chooseLogRow(next, event).catch(report);
});
document.querySelectorAll('[data-action]').forEach(node => {
  node.addEventListener('click', () => operate(node.dataset.action, { ref }));
});
byId('empty').textContent = '正在查找 Git 仓库…';
byId('empty').hidden = false;
installTools();
syncButtons();
window.addEventListener('DOMContentLoaded', () => {
  call('ready').then(initial => {
    if (surface.contains('surface-change')) return showChangeDiff(initial.view);
    if (surface.contains('surface-file')) return showFileHistory(initial.view);
    restorePreferences(initial.preferences);
    setView(initial.view);
    return refresh(undefined, false);
  }).catch(report);
});
