function openWorkflow(title) {
  const dialog = byId('workflow');
  const header = element('div', 'workflow-bar');
  const heading = element('strong', '', title);
  heading.id = 'workflowTitle';
  header.append(heading, button('关闭', '', () => dialog.close()));
  const body = element('div', 'workflow-body');
  const footer = element('div', 'workflow-bar');
  dialog.replaceChildren(header, body, footer);
  dialog.showModal();
  return { dialog, body, footer };
}

async function showFileHistory(initial) {
  root = initial.root;
  let cursor = initial.cursor;
  byId('empty').hidden = true;
  byId('fileHistory').hidden = false;
  byId('historyPath').textContent = cursor.path;
  const more = byId('moreHistory');
  const list = byId('historyEntries');
  const load = async () => {
    more.disabled = true;
    try {
      const page = await call('fileHistory', cursor);
      for (const entry of page.entries) {
        const row = button('', 'file-history-row', () => {
          call('fileHistoryDiff', { path: entry.path, hash: entry.hash }).catch(report);
        });
        const filename = entry.previous ? entry.previous + ' → ' + entry.path : entry.path;
        row.title = '查看差异 · ' + entry.hash + '\n' + filename;
        row.append(element('code', '', entry.hash.slice(0, 8)), element('span', 'subject', entry.subject),
          element('span', 'metadata', entry.author), element('time', 'metadata', formatDate(entry.date)),
          element('span', 'metadata', entry.status + ' · ' + filename));
        list.append(row);
      }
      cursor = page.next;
      more.hidden = !cursor;
      if (!list.childElementCount) list.append(element('div', 'hint', '此版本没有该文件的提交记录。'));
    } finally {
      more.disabled = false;
    }
  };
  more.addEventListener('click', () => load().catch(report));
  await load();
}

async function editRebasePlan(repository, hash) {
  const plan = await call('rebasePlan', { hash }, repository);
  if (root !== repository) return;
  const { dialog, body, footer } = openWorkflow('交互式变基 · ' + plan.branch.slice('refs/heads/'.length));
  const { entries } = plan;
  const titles = new Map(entries.map(entry => [entry.hash, entry.message.split('\n')[0]]));
  const hint = element('span');
  const start = button('开始变基…', 'primary', () => {
    dialog.close();
    operate('interactiveRebase', plan, repository);
  });
  footer.append(hint, start);
  const choices = [
    ['pick', '保留 Pick'], ['reword', '改说明 Reword'], ['squash', '合并说明 Squash'],
    ['fixup', '仅合并改动 Fixup'], ['drop', '丢弃 Drop']
  ];
  const validate = () => {
    const first = entries.find(entry => entry.action !== 'drop');
    const error = first && ['fixup', 'squash'].includes(first.action) ? '首个保留的提交不能合并到前一条。'
      : !first && !plan.base ? '请至少保留一个提交。'
        : entries.some(entry => entry.action === 'reword' && !entry.message.trim()) ? '请输入新的提交说明。' : '';
    hint.textContent = error || '从上到下按顺序执行。Squash 和 Fixup 合并到前一条保留的提交。';
    start.disabled = Boolean(error);
  };
  const render = () => {
    body.replaceChildren();
    if (plan.published) body.append(element('p', 'plan-warning', '此范围包含已发布的提交。重写后请先与协作者确认。'));
    if (plan.merges) body.append(element('p', 'plan-warning', '该范围有 ' + plan.merges + ' 个合并提交，变基将展开历史，不保留合并节点。'));
    entries.forEach((entry, index) => {
      const row = element('div', 'rebase-row');
      const action = element('select');
      action.setAttribute('aria-label', '操作 · ' + entry.hash.slice(0, 8));
      for (const [value, label] of choices) action.add(new Option(label, value));
      action.value = entry.action;
      const message = element('textarea');
      message.rows = 3;
      message.value = entry.message;
      message.setAttribute('aria-label', '提交说明 · ' + entry.hash.slice(0, 8));
      message.addEventListener('input', () => {
        entry.message = message.value;
        validate();
      });
      const summary = element('span', 'subject', titles.get(entry.hash));
      summary.title = summary.textContent;
      const sync = () => {
        entry.action = action.value;
        message.hidden = entry.action !== 'reword';
        row.classList.toggle('dropped', entry.action === 'drop');
      };
      action.addEventListener('change', () => { sync(); validate(); });
      const move = (direction, label) => {
        const target = index + direction;
        const control = button(label, '', () => {
          entries.splice(index, 1);
          entries.splice(target, 0, entry);
          render();
          body.querySelectorAll('select')[target].focus();
        });
        control.disabled = target < 0 || target >= entries.length;
        control.title = direction < 0 ? '上移' : '下移';
        return control;
      };
      row.append(action, element('code', '', entry.hash.slice(0, 8)), summary, move(-1, '↑'), move(1, '↓'), message);
      body.append(row);
      sync();
    });
    validate();
  };
  render();
}

function showPushPreview(repository, preview, afterCommit) {
  const target = preview.remote + '/' + preview.destination;
  const { body, footer, dialog } = openWorkflow((afterCommit ? '提交成功 · ' : '') + '推送预览 · ' + preview.branch + ' → ' + target);
  const list = element('div', 'outgoing-commits');
  const files = element('div', 'outgoing-files');
  const columns = element('div', 'outgoing');
  columns.append(list, files);
  body.append(columns);
  const all = button('全部文件差异 · ' + preview.files.length, '', () => showFiles());
  const more = button('加载更多', '', async () => {
    more.disabled = true;
    try {
      const page = await call('pushLog', { token: preview.token, offset: preview.commits.length }, repository);
      preview.commits.push(...page.commits);
      appendCommits(page.commits);
      more.hidden = !page.hasMore;
    } catch (error) {
      more.textContent = error.message;
    } finally {
      more.disabled = false;
    }
  });
  more.hidden = !preview.hasMore;
  list.append(all, more);
  let focused;
  async function showFiles(commit) {
    focused = commit;
    for (const row of list.querySelectorAll('[data-hash]')) {
      row.setAttribute('aria-pressed', String(row.dataset.hash === commit?.hash));
    }
    files.replaceChildren(element('div', 'hint', '正在读取改动…'));
    try {
      const detail = commit && await call('detail', { hash: commit.hash }, repository);
      if (focused !== commit || root !== repository) return;
      const changes = detail ? detail.files : preview.files;
      const data = detail ? { hash: commit.hash, parentIndex: 0 } : { before: preview.base, after: preview.hash };
      files.replaceChildren(...changes.map(file => fileRow(file, data, undefined, file.path, detail ? 'diff' : 'branchDiff')));
      if (!changes.length) files.append(element('div', 'hint', '没有文件差异。'));
    } catch (error) {
      if (focused === commit) files.replaceChildren(element('div', 'hint', error.message));
    }
  }
  function appendCommits(commits) {
    for (const commit of commits) {
      const row = button('', 'commit-row outgoing-row', () => showFiles(commit));
      row.dataset.hash = commit.hash;
      row.title = commit.subject + ' · ' + commit.author;
      row.append(element('code', '', commit.hash.slice(0, 8)), element('span', 'subject', commit.subject));
      list.insertBefore(row, more);
    }
  }
  appendCommits(preview.commits);
  showFiles();
  const current = preview.before && !preview.commits.length && !preview.setup;
  const message = preview.diverged ? '目标分支有本地尚未包含的提交，请先更新分支。'
    : current ? '没有待推送的提交。'
      : (preview.before ? '基于本地远程跟踪引用 ' + preview.before.slice(0, 8) : '本地没有该远程跟踪引用，将推送至 ' + target) +
        (preview.setup ? '，并设为上游' : '') + '。';
  const push = button('确认推送', 'primary', () => {
    dialog.close('push');
    operate('push', { token: preview.token, afterCommit }, repository);
  });
  push.disabled = Boolean(preview.diverged || current);
  footer.append(element('span', preview.diverged ? 'plan-warning' : '', message), push);
  dialog.returnValue = '';
  dialog.addEventListener('close', () => {
    if (dialog.returnValue !== 'push' && root === repository) {
      showNotice('info', (afterCommit ? '提交成功，' : '') + '未推送。', 2800);
    }
  }, { once: true });
}
