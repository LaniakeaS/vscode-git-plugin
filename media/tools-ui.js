const branchOptions = { directories: true, tags: true, mine: false, click: 'filter' };
const graphOptions = { sort: 'topo', firstParent: false, noMerges: false };
const displayOptions = { details: true, refs: true, compactRefs: true, showTagNames: false, refsLeft: false,
  author: true, date: true, hash: true };
const disclosureState = new Map();
let favorites;
let myBranches = new Set();
let myBranchLoading = false;
let selectedRefId = 'HEAD';
let anchorHash = '';
let popupTrigger;
let branchesHidden = false;

function savePreferences(data) {
  call('preferences', data).catch(report);
}

function saveDisclosure() {
  savePreferences({ disclosure: [...disclosureState].map(([repository, groups]) => [repository, [...groups]]) });
}

function restorePreferences(saved) {
  if (saved.favorites) favorites = saved.favorites;
  if (saved.disclosure) {
    for (const [repository, groups] of saved.disclosure) disclosureState.set(repository, new Map(groups));
  }
  Object.assign(branchOptions, saved.branchOptions);
  Object.assign(graphOptions, saved.graphOptions);
  Object.assign(displayOptions, saved.displayOptions);
  if (saved.branchesHidden !== undefined) setBranchVisibility(!saved.branchesHidden, true);
  if (saved.groupFiles !== undefined) {
    groupFiles = saved.groupFiles;
    renderCommitFiles();
  }
  if (!state || surface.contains('surface-sidebar')) return;
  if (saved.branchOptions?.mine) refreshMyBranches().then(renderRefs).catch(report);
  if (saved.branchOptions || saved.disclosure || saved.favorites) renderRefs();
  if (saved.graphOptions) loadLog({ preserve: true }).catch(report);
  else if (saved.displayOptions) renderLog();
}

function activeRef() {
  return state?.refs.find(item => item.id === selectedRefId);
}

function shortcut(label, symbol, run, enabled = () => Boolean(state), pressed) {
  const node = button('', 'tool-button', event => run(event.currentTarget));
  node.append(icon(symbol));
  node.title = label;
  node.setAttribute('aria-label', label);
  node.sync = () => {
    node.disabled = !enabled();
    if (pressed) node.setAttribute('aria-pressed', String(pressed()));
  };
  return node;
}

function openPopup(items, trigger, position) {
  const menu = byId('popup');
  popupTrigger = trigger;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', trigger.getAttribute('aria-label') || trigger.title || 'Git 操作');
  menu.replaceChildren(...items.map(item => {
    if (!item) {
      const separator = element('hr');
      separator.setAttribute('role', 'separator');
      return separator;
    }
    const node = button(item.label, 'menu-item', () => {
      closePopup(true);
      Promise.resolve().then(item.run).catch(report);
    });
    node.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
    if (item.checked !== undefined) node.setAttribute('aria-checked', String(item.checked));
    node.disabled = item.enabled === false;
    if (item.reason) node.title = item.reason;
    return node;
  }));
  placePopup(trigger, position);
  menu.querySelector('button:not(:disabled)')?.focus();
}

function placePopup(trigger, position) {
  const menu = byId('popup');
  const bounds = trigger.getBoundingClientRect();
  menu.hidden = false;
  menu.style.left = Math.max(4, Math.min(position?.x ?? bounds.left, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(position?.y ?? bounds.bottom, innerHeight - menu.offsetHeight - 4)) + 'px';
}

function closePopup(restore) {
  const menu = byId('popup');
  if (menu.hidden) return;
  menu.hidden = true;
  if (restore) popupTrigger?.focus();
  popupTrigger = undefined;
}

function setFavorite(item) {
  const saved = new Set(favorites[root] || []);
  if (saved.has(item.id)) saved.delete(item.id);
  else saved.add(item.id);
  favorites[root] = [...saved];
  savePreferences({ favorites });
  renderRefs();
}

function isFavorite(item) {
  return favorites[root]?.includes(item.id) || false;
}

function setBranchVisibility(visible, restoring = false) {
  branchesHidden = !visible;
  byId('history').classList.toggle('branches-hidden', branchesHidden);
  byId('showBranches').hidden = visible;
  if (restoring) return;
  savePreferences({ branchesHidden });
  (visible ? byId('refSearch') : byId('showBranches')).focus();
}

function showRefMenu(item, trigger, position) {
  const current = item.type === 'heads' && item.name === state.head;
  const local = item.type === 'heads';
  const remote = item.type === 'remotes';
  const tracks = Boolean(item.upstream || remote);
  const hasHead = Boolean(state.headHash);
  const enabled = !busy;
  const op = (label, action, available = true) => ({
    label, enabled: enabled && available, run: () => operate(action, { ref: item.id })
  });
  const action = (label, run, available = true) => ({ label, run, enabled: available });
  openPopup([
    op(item.type === 'tags' ? '检出标签' : '切换到分支', 'switch', !current),
    op('从此处创建分支…', 'branch'),
    op('切换并变基到当前分支…', 'checkoutRebase', local && !current && state.head !== 'HEAD'),
    null,
    action('与当前分支比较', () => openComparison(item.id), hasHead && !current),
    action('与工作区比较…', () => call('compareWorking', { ref: item.id })),
    op('将当前分支变基到此处…', 'rebase', hasHead && !current),
    op('合并到当前分支…', 'merge', hasHead && !current),
    op('从此处创建工作树…', 'worktree'),
    null,
    op('更新所选分支', 'updateRef', local && item.upstream?.startsWith('refs/remotes/')),
    op('获取此分支', 'fetchRef', tracks),
    op('拉取到当前分支（合并）…', 'pullRef', tracks && hasHead),
    op('拉取到当前分支（变基）…', 'pullRefRebase', tracks && hasHead),
    op('推送分支…', 'pushRef', local),
    null,
    action('在日志中定位分支尖端', () => jumpTo(item.id)),
    action('复制名称', () => call('copyRef', { ref: item.id })),
    action(isFavorite(item) ? '取消收藏' : '收藏', () => setFavorite(item)),
    op('重命名…', 'rename', local),
    op(remote ? '删除远程分支…' : item.type === 'tags' ? '删除标签…' : '删除分支…', 'delete', !current)
  ], trigger, position);
}

function renderBranchTree() {
  const list = byId('refList');
  const query = byId('refSearch').value.trim().toLowerCase();
  const rootState = disclosureState.get(root) || new Map();
  disclosureState.set(root, rootState);
  const group = (name, key, defaultOpen, showIcon) => {
    const details = element('details', 'ref-group');
    details.open = Boolean(query) || (rootState.get(key) ?? defaultOpen);
    details.dataset.key = key;
    const summary = element('summary');
    if (showIcon) summary.append(icon('folder'));
    summary.append(element('span', '', name));
    summary.title = name;
    details.append(summary);
    summary.addEventListener('click', () => {
      rootState.set(key, !details.open);
      saveDisclosure();
    });
    return details;
  };
  const renderTree = (parent, tree, key, type, depth) => {
    for (const { ref: item, label } of tree.items) parent.append(refButton(label, item.id, item));
    for (const [name, folder] of tree.folders) {
      const folderKey = key + '/' + name;
      const child = group(name, folderKey, type === 'remotes' && depth === 0, true);
      renderTree(child, folder, folderKey, type, depth + 1);
      parent.append(child);
    }
  };
  list.replaceChildren(refButton('全部提交', ''), refButton('HEAD · 当前', 'HEAD'));
  for (const [type, title] of [['heads', '本地分支'], ['remotes', '远程分支'], ['tags', '标签']]) {
    if (type === 'tags' && !branchOptions.tags) continue;
    let refs = state.refs.filter(item => item.type === type && item.name.toLowerCase().includes(query));
    if (branchOptions.mine && type !== 'tags') refs = refs.filter(item => myBranches.has(item.id));
    if (!refs.length) continue;
    refs.sort((left, right) => Number(isFavorite(right)) - Number(isFavorite(left)) || left.name.localeCompare(right.name));
    const section = group(title, type, type !== 'tags', false);
    renderTree(section, groupRefs(refs, branchOptions.directories, type === 'remotes'), type, type, 0);
    list.append(section);
  }
  if ((query || branchOptions.mine) && !list.querySelector('.ref-group')) {
    list.append(element('div', 'hint', '没有匹配的分支或标签。'));
  }
}

function changeDisclosure(open) {
  const stored = disclosureState.get(root);
  for (const detail of byId('refList').querySelectorAll('details')) {
    detail.open = open;
    stored.set(detail.dataset.key, open);
  }
  saveDisclosure();
}

function refButton(label, id, item) {
  const current = item?.type === 'heads' && item.name === state.head;
  const node = button('', 'ref', async () => {
    selectedRefId = id;
    markRefSelection();
    if (branchOptions.click === 'jump' && id) await jumpTo(id).catch(report);
    else await applyRefFilter(id).catch(report);
  });
  node.append(icon(item?.type === 'tags' ? 'tag' : item ? isFavorite(item) ? 'star' : 'branch' : 'target'));
  node.append(element('span', 'ref-label', label));
  if (item?.ahead || item?.behind) {
    const counts = [item.ahead ? '↑' + item.ahead : '', item.behind ? '↓' + item.behind : ''].filter(Boolean).join(' ');
    const badge = element('span', 'ref-count', counts);
    badge.title = '相对上游领先 ' + item.ahead + '、落后 ' + item.behind + ' 个提交';
    node.append(badge);
  }
  node.title = current ? item.name + '（当前分支）' : item?.name || label;
  node.dataset.ref = id;
  node.setAttribute('aria-pressed', String(id === selectedRefId));
  if (current) node.classList.add('current');
  if (item && isFavorite(item)) node.classList.add('favorite');
  const menuRef = item || (id === 'HEAD' && state.refs.find(ref => ref.type === 'heads' && ref.name === state.head));
  if (menuRef) {
    node.setAttribute('aria-haspopup', 'menu');
    const showMenu = position => {
      selectedRefId = id;
      markRefSelection();
      showRefMenu(menuRef, node, position);
    };
    node.addEventListener('contextmenu', event => {
      event.preventDefault();
      showMenu({ x: event.clientX, y: event.clientY });
    });
    node.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      showMenu();
    });
  }
  return node;
}

async function refreshMyBranches() {
  const repository = root;
  const ids = await call('myBranches');
  if (repository === root) myBranches = new Set(ids);
}

function markRefSelection() {
  for (const node of byId('refList').querySelectorAll('.ref')) {
    node.setAttribute('aria-pressed', String(node.dataset.ref === selectedRefId));
  }
  syncButtons();
}

function renderRefFilter() {
  const field = byId('branchFilter');
  const options = [['', '全部分支和标签'], ['HEAD', 'HEAD（当前分支）']];
  const groups = [['heads', '本地'], ['remotes', '远程'], ['tags', '标签']];
  const toOption = ([id, name]) => {
    const option = element('option', '', name);
    option.value = id;
    return option;
  };
  field.replaceChildren(...options.map(toOption));
  for (const [type, title] of groups) {
    const items = state.refs.filter(item => item.type === type);
    if (!items.length) continue;
    const group = element('optgroup');
    group.label = title;
    group.append(...items.map(item => toOption([item.id, item.name])));
    field.append(group);
  }
  field.value = ref;
}

async function applyRefFilter(id) {
  ref = id;
  anchorHash = '';
  byId('branchFilter').value = id;
  await loadLog({ resetScroll: true });
}

async function jumpTo(value, optional = false) {
  const repository = root;
  const target = await call('resolve', { value, optional });
  if (!target || repository !== root) return false;
  const hasTarget = () => commits.some(commit => commit.hash === target.hash);
  if (!hasTarget() && !target.ref && (loadingLog || !byId('loadMore').hidden)) {
    if (!await loadLog({ append: !loadingLog, targetHash: target.hash })) return true;
  }
  const restricted = ref || anchorHash || Object.keys(filters).length || graphOptions.firstParent || graphOptions.noMerges;
  if (!hasTarget() && (restricted || target.ref)) {
    filters = {};
    anchorHash = '';
    filtersForm.reset();
    byId('dateFilter').textContent = '日期';
    graphOptions.noMerges = false;
    graphOptions.firstParent = false;
    ref = target.ref;
    byId('branchFilter').value = ref;
    if (!await loadLog({ targetHash: target.hash })) return true;
  }
  // A commit reachable only through the reflog is absent from --all.
  if (!hasTarget()) {
    anchorHash = target.hash;
    if (!await loadLog({ targetHash: target.hash })) return true;
  }
  revealLogRow(target.hash);
  if (selectedHash !== target.hash || selectedCommits.size > 1) await selectCommit(target.hash);
  return true;
}

function showBranchSettings(trigger) {
  openPopup([
    { label: '按前缀分组', checked: branchOptions.directories, run: () => {
      branchOptions.directories = !branchOptions.directories;
      savePreferences({ branchOptions });
      renderRefs();
    } },
    { label: '显示标签', checked: branchOptions.tags, run: () => {
      branchOptions.tags = !branchOptions.tags;
      savePreferences({ branchOptions });
      renderRefs();
    } },
    null,
    ...[['filter', '单击时筛选日志'], ['jump', '单击时定位分支尖端']].map(([mode, label]) => ({
      label, checked: branchOptions.click === mode, run: () => {
        branchOptions.click = mode;
        savePreferences({ branchOptions });
      }
    }))
  ], trigger);
}

function showGraphOptions(trigger) {
  openPopup([
    ...[['topo', '拓扑顺序'], ['date', '按提交日期排序']].map(([sort, label]) => ({
      label, checked: graphOptions.sort === sort, run: () => {
        graphOptions.sort = sort;
        savePreferences({ graphOptions });
        return loadLog({ resetScroll: true });
      }
    })),
    null,
    ...[['firstParent', '仅第一父提交'], ['noMerges', '隐藏合并提交']].map(([key, label]) => ({
      label, checked: graphOptions[key], run: () => {
        graphOptions[key] = !graphOptions[key];
        savePreferences({ graphOptions });
        return loadLog({ resetScroll: true });
      }
    }))
  ], trigger);
}

function showLogSettings(trigger) {
  openPopup([
    { label: '分支面板', checked: !branchesHidden, run: () => setBranchVisibility(branchesHidden) },
    ...[['details', '提交详情'], ['refs', '分支和标签标记'],
      ['compactRefs', '紧凑引用视图'], ['showTagNames', '显示标签名称'], ['refsLeft', '在左侧显示引用'],
      ['author', '作者列'], ['date', '日期列'], ['hash', '哈希列']].map(([key, label]) => ({
      label, checked: displayOptions[key], run: () => {
        displayOptions[key] = !displayOptions[key];
        savePreferences({ displayOptions });
        renderLog();
      }
    }))
  ], trigger);
}

function setSearchRule(buttonId) {
  const control = byId(buttonId);
  control.setAttribute('aria-pressed', String(control.getAttribute('aria-pressed') !== 'true'));
  if (filtersForm.elements.query.value.trim()) filtersForm.requestSubmit();
}

function showDateFilter(trigger) {
  const menu = byId('popup');
  popupTrigger = trigger;
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', '按日期筛选');
  const form = element('form', 'date-popover');
  const fields = [['since', '起始日期'], ['until', '结束日期']].map(([name, label]) => {
    const row = element('label', '', label);
    const input = element('input');
    input.type = 'date';
    input.name = name;
    input.value = filtersForm.elements[name].value;
    row.append(input);
    form.append(row);
    return input;
  });
  const apply = element('button', '', '应用');
  apply.type = 'submit';
  form.append(button('不限日期', '', () => {
    fields.forEach(input => { input.value = ''; });
    form.requestSubmit();
  }), apply);
  form.addEventListener('submit', event => {
    event.preventDefault();
    for (const field of fields) filtersForm.elements[field.name].value = field.value;
    closePopup(true);
    filtersForm.requestSubmit();
  });
  menu.replaceChildren(form);
  placePopup(trigger);
  fields[0].focus();
}

function installTools() {
  favorites = vscode.getState()?.favorites || {};
  const selected = () => Boolean(activeRef());
  const current = () => activeRef()?.type === 'heads' && activeRef().name === state.head;
  const tracked = () => !busy && activeRef()?.type === 'heads' && activeRef().upstream?.startsWith('refs/remotes/');
  const groups = () => Boolean(byId('refList').querySelector('details'));
  const operation = (label, symbol, action, enabled) => shortcut(label, symbol,
    () => operate(action, { ref: activeRef()?.id }), enabled || (() => Boolean(state) && !busy));
  const separator = element('hr', 'tool-separator');
  const branchTools = [
    shortcut('隐藏分支面板', 'hide', () => setBranchVisibility(false)),
    operation('从所选分支新建分支', 'add', 'branch', () => !busy &&
      ((selectedRefId === 'HEAD' && Boolean(state?.headHash)) || (selected() && activeRef().type !== 'tags'))),
    operation('更新所选分支', 'update', 'updateRef', tracked),
    operation('删除所选引用', 'trash', 'delete', () => !busy && selected() && !current()),
    shortcut('与当前分支比较', 'compare', () => openComparison(activeRef().id).catch(report),
      () => Boolean(state?.headHash) && selected() && !current() && activeRef().type !== 'tags'),
    shortcut('我的分支', 'search', async () => {
      const repository = root;
      myBranchLoading = true;
      syncButtons();
      try {
        const next = !branchOptions.mine;
        if (next) await refreshMyBranches();
        if (root === repository) {
          branchOptions.mine = next;
          savePreferences({ branchOptions });
          renderRefs();
        }
      } catch (error) {
        report(error);
      } finally {
        myBranchLoading = false;
        syncButtons();
      }
    }, () => Boolean(state?.headHash) && !myBranchLoading, () => branchOptions.mine),
    operation('获取所有远程', 'fetch', 'fetchAll', () => Boolean(state?.hasRemotes) && !busy),
    shortcut('收藏所选引用', 'star', () => setFavorite(activeRef()), selected, () => selected() && isFavorite(activeRef())),
    shortcut('定位所选分支尖端', 'target', () => jumpTo(selectedRefId).catch(report),
      () => selected() || (selectedRefId === 'HEAD' && Boolean(state?.headHash))),
    separator,
    shortcut('分支面板设置', 'settings', showBranchSettings),
    shortcut('全部展开', 'expand', () => changeDisclosure(true), groups),
    shortcut('全部折叠', 'collapse', () => changeDisclosure(false), groups)
  ];
  byId('branchTools').append(...branchTools);
  const show = shortcut('显示分支面板', 'show', () => setBranchVisibility(true));
  show.id = 'showBranches';
  show.hidden = true;
  const graph = shortcut('提交图选项', 'graph', showGraphOptions);
  const logTools = [
    show,
    graph,
    operation('构建 Git 提交图索引', 'index', 'index'),
    shortcut('刷新提交历史', 'refresh', () => refresh().catch(report)),
    shortcut('拣选选中的提交', 'cherry', () => operate('cherryPick', { hash: selectedHash, parentIndex: selectedParent }),
      () => !busy && selectedCommits.size === 1 && Boolean(selectedDetail)),
    shortcut('日志显示选项', 'eye', showLogSettings),
    shortcut('跳转到哈希、分支或标签', 'search', () => jumpTo().catch(report))
  ];
  byId('logTools').append(...logTools);
  const popup = byId('popup');
  document.addEventListener('pointerdown', event => {
    if (!popup.contains(event.target) && !popupTrigger?.contains(event.target)) closePopup(false);
  });
  document.addEventListener('keydown', event => {
    if (popup.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closePopup(true);
    }
    if (popup.getAttribute('role') !== 'menu') return;
    const items = [...popup.querySelectorAll('button:not(:disabled)')];
    const index = items.indexOf(document.activeElement);
    const next = { ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length, Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  });
  byId('dateFilter').addEventListener('click', event => showDateFilter(event.currentTarget));
  byId('branchFilter').addEventListener('change', event => {
    selectedRefId = event.target.value;
    markRefSelection();
    applyRefFilter(event.target.value).catch(report);
  });
  byId('regexSearch').addEventListener('click', () => setSearchRule('regexSearch'));
  byId('caseSearch').addEventListener('click', () => setSearchRule('caseSearch'));
}
