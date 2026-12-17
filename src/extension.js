const vscode = require('vscode');
const path = require('node:path');
const { constants: fsFlags } = require('node:fs');
const fs = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const { readInlineDiff, selectedPatch, UnsupportedDiff } = require('./partial');
const { registerNativeDiff } = require('./nativeDiff');
const { readRebasePlan, runInteractiveRebase, rebaseEditor } = require('./rebase');
const { resolvePush, readOutgoing } = require('./push');
const { createGit, readRepository, readChanges, readIntegration, readConflictStages, readLog, readCommit, readComparison, readBranchComparison, readRevisionFiles,
  readCommitMetadata, readCommitPatch, readChangePatch, findCommitChildren, findMyBranches, readStashes, readStashFiles, shelfMessage, restoreShelf,
  stagingPaths, changeVersion, batchArguments, readFileHistory, objectId } = require('./git');

const scheme = 'git-workbench-revision';
const title = 'Git Workbench';
const cancelled = { cancelled: true };

function activate(context) {
  let panel;
  let showPanelView;
  let gitApi;
  let dockView = 'history';
  let showDockView;
  const consoleEntries = new Map();
  const operationRoots = new Set();
  const surfaceEvents = new vscode.EventEmitter();
  context.subscriptions.push(surfaceEvents);
  const sessionState = {
    consoleEntries, operationRoots, surfaceEvents, states: new Map(), changedFiles: new Set(), preferences: context.workspaceState
  };
  sessionState.openNativeDiff = registerNativeDiff(context, sessionState);
  const mediaUri = vscode.Uri.joinPath(context.extensionUri, 'media');

  async function loadGitApi() {
    const extension = vscode.extensions.getExtension('vscode.git');
    gitApi ??= (await extension?.activate())?.getAPI(1);
  }

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('gitWorkbench.workspaceChanges', {
      async resolveWebviewView(view) {
        await loadGitApi();
        view.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
        createSession(view, context.extensionUri, git, gitApi, output, sessionState, 'changes', 'sidebar');
      }
    }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('gitWorkbench.docked', {
      async resolveWebviewView(view) {
        await loadGitApi();
        view.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
        showDockView = createSession(view, context.extensionUri, git, gitApi, output, sessionState, dockView, 'dock');
        view.onDidDispose(() => { showDockView = undefined; });
      }
    }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('gitWorkbench.openBottom', async view => {
      dockView = view === 'console' ? 'console' : 'history';
      await vscode.commands.executeCommand('workbench.action.positionPanelBottom');
      await vscode.commands.executeCommand('workbench.action.alignPanelJustify');
      await vscode.commands.executeCommand('gitWorkbench.workspaceChanges.focus');
      await vscode.commands.executeCommand('gitWorkbench.docked.focus');
      showDockView?.(dockView);
    })
  );
  const output = vscode.window.createOutputChannel(title);
  const git = (...args) => createGit(gitApi?.git.path)(...args);
  const changePanels = new Map();
  sessionState.openChange = (root, file, staged, diff) => {
    const key = JSON.stringify([root, file.path, diff.left, diff.right]);
    const existing = changePanels.get(key);
    if (existing) {
      existing.reveal(existing.viewColumn);
      existing.webview.postMessage({ event: 'changed', roots: [root] });
      return;
    }
    const change = vscode.window.createWebviewPanel('gitWorkbench.changeDiff', '改动 · ' + path.basename(file.path),
      vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaUri] });
    changePanels.set(key, change);
    change.onDidDispose(() => changePanels.delete(key));
    createSession(change, context.extensionUri, git, gitApi, output, sessionState, { root, path: file.path, staged, diff }, 'change');
  };

  context.subscriptions.push(vscode.commands.registerCommand('gitWorkbench.fileHistory', async resource => {
    const uri = resource || vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== 'file') throw new Error('请选择仓库中的文件。');
    await loadGitApi();
    const root = gitApi?.getRepository(uri)?.rootUri.fsPath ||
      (await git(path.dirname(uri.fsPath), ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    const filename = path.relative(root, uri.fsPath).split(path.sep).join('/');
    await sessionState.openHistory(root, filename);
  }));

  sessionState.openHistory = async (root, filename, hash) => {
    if (!hash) {
      const changes = await readChanges(git, root);
      filename = changes.staged.find(file => file.path === filename && file.status === 'R')?.previous || filename;
      hash = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
    }
    const cursor = { path: filename, hash };
    const history = vscode.window.createWebviewPanel('gitWorkbench.fileHistory', '文件历史 · ' + path.basename(filename),
      vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaUri] });
    createSession(history, context.extensionUri, git, gitApi, output, sessionState, { root, cursor }, 'file');
  };

  context.subscriptions.push(output, vscode.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(uri) {
      const { root, revision, file } = JSON.parse(uri.query);
      if (!revision) return '';
      const content = await git(root, ['show', (revision === ':' ? ':' : revision + ':') + file], { encoding: 'buffer' });
      if (content.includes(0)) throw new Error('这个版本是二进制文件，无法打开文本差异。');
      return content.toString('utf8');
    }
  }));

  const navigation = [
    ['提交历史', 'git-commit', 'history'],
    ['工作区改动', 'diff', 'changes'],
    ['控制台', 'terminal', 'console']
  ].map(([label, icon, view]) => {
    const item = new vscode.TreeItem(label);
    item.id = view;
    item.iconPath = new vscode.ThemeIcon(icon);
    item.command = { command: 'gitWorkbench.open', title: label, arguments: [view] };
    return item;
  });
  context.subscriptions.push(vscode.window.registerTreeDataProvider('gitWorkbench.navigation', {
    getTreeItem: item => item,
    getChildren: () => navigation
  }));

  function reveal(view) {
    panel.reveal(panel.viewColumn);
    if (view) showPanelView(view);
  }

  context.subscriptions.push(vscode.commands.registerCommand('gitWorkbench.open', async requestedView => {
    const view = ['history', 'changes', 'console'].includes(requestedView) ? requestedView : undefined;
    if (panel) {
      reveal(view);
      return;
    }

    try {
      await loadGitApi();
      if (panel) {
        reveal(view);
        return;
      }
      panel = vscode.window.createWebviewPanel(
        'gitWorkbench', title, vscode.ViewColumn.Active, {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [mediaUri]
        }
      );
      showPanelView = createSession(panel, context.extensionUri, git, gitApi, output, sessionState, view);
      panel.onDidDispose(() => {
        panel = undefined;
        showPanelView = undefined;
      });
    } catch (error) {
      vscode.window.showErrorMessage(title + ' · ' + error.message);
    }
  }));
}

function createSession(panel, extensionUri, git, gitApi, output, shared, initialView, mode = 'editor') {
  const { webview } = panel;
  const { consoleEntries, operationRoots, surfaceEvents } = shared;
  const repositories = new Map();
  if (mode === 'file' || mode === 'change') repositories.set(initialView.root, undefined);
  const subscriptions = [];
  const repoListeners = new Map();
  const ownBranches = new Map();
  const dirty = new Set();
  const integrationActions = new Set(['merge', 'rebase', 'checkoutRebase', 'updateRef', 'pullRef', 'pullRefRebase',
    'pull', 'cherryPick', 'revert', 'interactiveRebase', 'conflictContinue', 'conflictSkip', 'conflictAbort']);
  let changedTimer;
  let view = initialView || 'history';
  let ready = false;
  let pendingPush;

  function notifyChange(root, filesOnly = false) {
    if (mode === 'file' || (mode === 'change' && (!panel.visible || (root && root !== view.root)))) return;
    if (mode === 'change') {
      dirty.add(view.root);
    } else if (root) {
      if (filesOnly) shared.changedFiles.add(root);
      else shared.states.delete(root);
      dirty.add(root);
    } else {
      shared.states.clear();
      shared.changedFiles.clear();
      dirty.clear();
      dirty.add(null);
    }
    clearTimeout(changedTimer);
    changedTimer = setTimeout(() => {
      webview.postMessage({ event: 'changed', roots: dirty.has(null) ? [] : [...dirty] });
      dirty.clear();
    }, 300);
  }

  function setupRepository(repo) {
    const root = repo.rootUri.fsPath;
    if (mode === 'change' && root !== view.root) return;
    repoListeners.set(root, repo.state.onDidChange(() => notifyChange(root)));
  }

  if (mode === 'change') subscriptions.push(panel.onDidChangeViewState(() => notifyChange(view.root)));
  for (const repo of gitApi?.repositories ?? []) setupRepository(repo);
  if (gitApi) {
    subscriptions.push(
      gitApi.onDidOpenRepository(repo => { setupRepository(repo); notifyChange(); }),
      gitApi.onDidCloseRepository(repo => {
        const root = repo.rootUri.fsPath;
        repoListeners.get(root)?.dispose();
        repoListeners.delete(root);
        notifyChange();
      })
    );
  }
  subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => notifyChange()),
    surfaceEvents.event(event => {
      if (event.event === 'changed') notifyChange(event.root, event.filesOnly);
      else if (event.event !== 'preferences' || event.origin !== mode) webview.postMessage(event);
    })
  );

  async function scan() {
    const found = new Map((gitApi?.repositories ?? []).map(repo => [repo.rootUri.fsPath, repo]));
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    await Promise.all(folders.map(async folder => {
      if (found.has(folder.uri.fsPath)) return;
      try {
        const root = (await git(folder.uri.fsPath, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
        if (root && !found.has(root)) found.set(root, undefined);
      } catch (error) {
        if (error.code !== 128 || !error.stderr?.includes('not a git repository')) throw error;
      }
    }));
    repositories.clear();
    for (const [root, repo] of found) repositories.set(root, repo);
    const editor = vscode.window.activeTextEditor?.document.uri;
    const active = [...found.keys()].filter(root => editor?.scheme === 'file' &&
      (editor.fsPath === root || editor.fsPath.startsWith(root + path.sep)))
      .sort((left, right) => right.length - left.length)[0];
    return {
      active,
      repositories: [...found.keys()].map(root => ({ root, name: path.basename(root) || root }))
        .sort((left, right) => left.root.localeCompare(right.root))
    };
  }

  async function request(message, nativeDiff) {
    if (message.type === 'ready') {
      ready = true;
      return { view, preferences: shared.preferences.get('preferences', {}) };
    }
    if (message.type === 'preferences') {
      const preferences = { ...shared.preferences.get('preferences', {}), ...message.data };
      await shared.preferences.update('preferences', preferences);
      surfaceEvents.fire({ event: 'preferences', data: message.data, origin: mode });
      return;
    }
    if (message.type === 'scan') return scan();
    if (message.type === 'openDock') return vscode.commands.executeCommand('gitWorkbench.openBottom', message.data?.view);
    if (!repositories.has(message.root)) throw new Error('此仓库已关闭。请刷新工作台。');
    const { root, data = {} } = message;
    if (mode === 'change' && message.type === 'refreshDiff') {
      if (operationRoots.has(root)) return;
      const previous = view.diff;
      if (previous && !data.force && await diffIsCurrent(root, previous)) return;
      const state = await readRepository(git, root);
      const next = await loadInlineDiff(root, state, view.path, view.staged);
      if (view.diff !== previous || operationRoots.has(root)) return;
      view.diff = next;
      return { diff: next };
    }
    if (message.type === 'openHistory') {
      if (data.hash) {
        const detail = await readCommit(git, root, requireHash(data.hash), data.parentIndex);
        const file = detail.files.find(item => item.path === data.path);
        if (!file) throw new Error('此文件不在提交中。');
        return shared.openHistory(root, file.path, detail.hash);
      }
      return shared.openHistory(root, (await findChangeFile(root, data)).path);
    }
    if (message.type === 'fileHistory') return readFileHistory(git, root, data);
    if (message.type === 'fileHistoryDiff') {
      const hash = requireHash(data.hash);
      const metadata = await readCommitMetadata(git, root, hash);
      const index = await chooseParent(metadata, '查看文件差异');
      if (index === undefined) return;
      const detail = await readCommit(git, root, hash, index);
      const file = detail.files.find(item => item.path === data.path);
      if (!file) return void vscode.window.showInformationMessage('相对该父提交，文件内容相同。');
      return openDiff(root, file, detail.parent, hash, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    }
    if (message.type === 'status') {
      const previous = shared.states.get(root);
      const filesOnly = shared.changedFiles.delete(root) && previous && !data.force;
      if (filesOnly || data.force || !previous) {
        const snapshot = filesOnly
          ? Promise.all([previous, readChanges(git, root)]).then(([state, changes]) => ({ ...state, ...changes }))
          : Promise.all([readRepository(git, root), readIntegration(git, root)])
            .then(([state, integration]) => ({ ...state, integration }));
        shared.states.set(root, snapshot);
        snapshot.catch(() => {
          if (shared.states.get(root) === snapshot) shared.states.delete(root);
        });
      }
      return shared.states.get(root);
    }
    if (message.type === 'openConflict') {
      const stages = await conflictStages(root, data.path);
      const uri = vscode.Uri.file(path.join(root, data.path));
      const editable = [2, 3].every(stage => /^100/.test(stages.get(stage)?.mode));
      return vscode.commands.executeCommand(editable && repositories.get(root) ? 'git.openMergeEditor' : 'vscode.open', uri);
    }
    if (message.type === 'console') return consoleEntries.get(root) || [];
    if (message.type === 'clearConsole') {
      consoleEntries.delete(root);
      surfaceEvents.fire({ event: 'consoleCleared', root });
      return;
    }
    if (message.type === 'prepareComparison') {
      const { ref, head } = await selectedRef(root, data.ref);
      if (ref.type === 'heads' && ref.name === head) throw new Error('请选择另一个分支。');
      const [before, after] = await Promise.all(['HEAD', ref.id].map(revision => resolveCommit(root, revision)));
      return { before, after, baseName: head === 'HEAD' ? '分离 HEAD' : head, targetName: ref.name };
    }
    if (['branchComparison', 'branchDiff'].includes(message.type)) {
      const { before, after } = data;
      if (!objectId.test(before) || !objectId.test(after)) throw new Error('比较版本无效。');
      if (message.type === 'branchComparison') {
        const offset = Number.isSafeInteger(data.offset) && data.offset > 0 ? data.offset : 0;
        return readBranchComparison(git, root, before, after, offset);
      }
      const file = (await readRevisionFiles(git, root, before, after)).find(item => item.path === data.path);
      if (!file) throw new Error('该文件不在分支差异中。');
      return openDiff(root, file, before, after);
    }
    if (message.type === 'compareWorking') {
      const revision = data.hash ? requireHash(data.hash) : (await selectedRef(root, data.ref)).ref.id;
      return compareWorking(root, revision, data.hash ? revision.slice(0, 8) : revision.replace(/^refs\/(heads|remotes|tags)\//, ''));
    }
    if (message.type === 'commitMenu') return commitEligibility(root, requireHash(data.hash));
    if (message.type === 'rebasePlan') return readRebasePlan(git, root, data.hash);
    if (message.type === 'pushLog') {
      if (!pendingPush || pendingPush.root !== root || data.token !== pendingPush.token ||
          !Number.isSafeInteger(data.offset) || data.offset < 1) throw new Error('请重新打开推送预览。');
      return readOutgoing(git, root, pendingPush.target, data.offset);
    }
    if (message.type === 'commitRelative') return chooseCommitRelative(root, requireHash(data.hash), data.child);
    if (message.type === 'exportPatch') {
      const hash = requireHash(data.hash);
      const detail = await readCommitMetadata(git, root, hash);
      const parentIndex = await chooseParent(detail, '导出补丁');
      if (parentIndex === undefined) return;
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(root, hash.slice(0, 8) + '.patch')),
        filters: { 'Git Patch': ['patch'] }
      });
      if (uri) await vscode.workspace.fs.writeFile(uri, await readCommitPatch(git, root, hash, parentIndex));
      return;
    }
    if (message.type === 'stashes') return readStashes(git, root);
    if (message.type === 'stashFiles' || message.type === 'stashDiff') {
      const stash = await lookupStash(root, data.hash);
      let files = await readStashFiles(git, root, stash.hash);
      if (stash.shelf) files = files.filter(file => stash.paths.includes(file.path));
      if (message.type === 'stashFiles') return files.map(({ status, path, previous }) => ({ status, path, previous }));
      const file = files.find(item => item.path === data.path);
      if (!file) throw new Error('这个文件不在该快照中。');
      return openDiff(root, file, file.before, file.after);
    }
    if (message.type === 'myBranches') {
      const [{ refs }, email] = await Promise.all([
        shared.states.get(root) || readRepository(git, root),
        git(root, ['config', '--get', 'user.email']).catch(error => {
          if (error.code === 1) return '';
          throw error;
        })
      ]);
      const identity = email.trim();
      const key = JSON.stringify([identity, refs.filter(item => item.type !== 'tags').map(item => [item.id, item.target])]);
      const previous = ownBranches.get(root);
      if (previous?.key === key) return previous.result;
      const result = findMyBranches(git, root, refs, identity);
      ownBranches.set(root, { key, result });
      try {
        return await result;
      } catch (error) {
        if (ownBranches.get(root)?.result === result) ownBranches.delete(root);
        throw error;
      }
    }
    if (message.type === 'copyRef') {
      const { ref } = await selectedRef(root, data.ref);
      return vscode.env.clipboard.writeText(ref.name);
    }
    if (message.type === 'resolve') {
      const input = data.value || await vscode.window.showInputBox({
        title: '跳转到提交', prompt: '输入提交哈希、分支或标签名称'
      });
      if (!input?.trim()) return;
      const value = input.trim();
      const { refs } = await (shared.states.get(root) || readRepository(git, root));
      const matches = refs.filter(item => item.name === value || item.id === value);
      let revision = value;
      if (matches.length > 1) {
        const item = await vscode.window.showQuickPick(matches.map(ref => ({
          label: ref.name, description: ref.id, ref
        })), { title: '选择要跳转的引用' });
        if (!item) return;
        revision = item.ref.id;
      } else if (matches.length) revision = matches[0].id;
      else if (value !== 'HEAD' && !/^[a-f0-9]{4,64}$/i.test(value)) throw new Error('找不到该分支、标签或提交。');
      try {
        const hash = (await git(root, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])).trim();
        return { hash, ref: matches.find(item => item.id === revision)?.id || '' };
      } catch (error) {
        if (error.code !== 128) throw error;
        if (data.optional) return;
        throw new Error('找不到唯一匹配的提交：' + value);
      }
    }
    if (message.type === 'reachable') {
      const hash = requireHash(data.hash);
      if (data.ref && data.ref !== 'HEAD' && !objectId.test(data.ref) && !/^refs\/(heads|remotes|tags)\/.+$/.test(data.ref)) {
        throw new Error('分支或标签无效。');
      }
      if (!data.ref && (await git(root, ['for-each-ref', '--count=1', '--contains=' + hash,
        '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])).trim()) return true;
      return git(root, ['merge-base', '--is-ancestor', hash, data.ref || 'HEAD']).then(() => true, error => {
        if (error.code === 1 || error.code === 128) return false;
        throw error;
      });
    }
    if (message.type === 'log') {
      const { ref, anchor, offset, currentBranchHead } = data;
      if (ref && ref !== 'HEAD' && !/^refs\/(heads|remotes|tags)\/.+$/.test(ref)) throw new Error('分支或标签无效。');
      if (anchor && !objectId.test(anchor)) throw new Error('提交哈希无效。');
      if (currentBranchHead && !objectId.test(currentBranchHead)) throw new Error('当前分支的提交哈希无效。');
      const limit = Number.isSafeInteger(data.limit) && data.limit > 0 ? Math.min(2500, data.limit) : undefined;
      return readLog(git, root, data, Math.max(0, Number(offset) || 0), limit);
    }
    if (message.type === 'detail' || (message.type === 'diff' && data.hash)) {
      if (!objectId.test(data.hash)) throw new Error('提交哈希无效。');
      const detail = await readCommit(git, root, data.hash, data.parentIndex);
      if (message.type === 'detail') return detail;
      const file = detail.files.find(item => item.path === data.path);
      if (!file) throw new Error('这个文件已不在当前提交视图中。');
      return openDiff(root, file, detail.parent, detail.hash);
    }
    if (['diff', 'compareChangeVersions', 'exportChangePatch', 'copyChangePatch',
      'openChangeFile', 'changeFileTimeline', 'copyChangePath'].includes(message.type)) {
      const state = await readRepository(git, root);
      if (mode === 'change' && message.type === 'diff') {
        data.path = view.path;
        data.staged = state.staged.some(file => file.path === view.path) &&
          (view.staged || !state.unstaged.some(file => file.path === view.path));
      }
      const file = findChangeFileInState(state, data);
      if (message.type === 'copyChangePath') return vscode.env.clipboard.writeText(file.path);
      if (message.type === 'exportChangePatch' || message.type === 'copyChangePatch') {
        if (file.status === 'U') throw new Error('请先解决文件冲突。');
        const patch = await readChangePatch(git, root, file, data.staged);
        if (!patch.length) throw new Error('该文件已没有可导出的改动。');
        if (message.type === 'copyChangePatch') return vscode.env.clipboard.writeText(patch.toString('utf8'));
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(path.join(root, file.path + '.patch')),
          filters: { 'Git Patch': ['patch'] }
        });
        if (uri) await vscode.workspace.fs.writeFile(uri, patch);
        return;
      }
      if (message.type === 'openChangeFile' || message.type === 'changeFileTimeline' || file.status === 'U') {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(root, file.path)));
        if (message.type === 'changeFileTimeline') return vscode.commands.executeCommand('timeline.focus');
        return;
      }
      if (message.type === 'diff' && !data.newWindow && ['?', 'A', 'M', 'D', 'R'].includes(file.status)) {
        if (data.lines) requireSavedFile(path.join(root, file.path));
        const diff = await loadInlineDiff(root, state, file.path, data.staged);
        if (diff && data.lines) return shared.openChange(root, file, data.staged, diff);
        if (diff) {
          const reload = async previous => {
            if (previous && await diffIsCurrent(root, previous)) return previous;
            return loadInlineDiff(root, await readRepository(git, root), file.path, data.staged);
          };
          const toggle = (snapshot, ids, checked) => request({
            type: 'operation', root, data: { action: checked ? 'unstageLines' : 'stageLines', ids, token: snapshot.token }
          }, snapshot);
          return shared.openNativeDiff({ root, file, staged: data.staged, diff, repo: repositories.get(root), reload, toggle });
        }
      }
      if (message.type === 'compareChangeVersions') {
        const staged = state.staged.find(item => item.path === file.path);
        const working = state.unstaged.find(item => item.path === file.path);
        if (state.headHash && staged?.status !== 'A' && staged?.status !== 'D' &&
            !['?', 'A', 'D'].includes(working?.status)) {
          const local = vscode.Uri.file(path.join(root, file.path));
          const head = revisionUri(root, state.headHash, staged?.previous || working?.previous || file.path);
          const index = revisionUri(root, ':index', working?.previous || file.path).with({ fragment: Date.now().toString() });
          return vscode.commands.executeCommand('vscode.changes', '比较三个版本 · ' + file.path, [
            [revisionUri(root, '', 'HEAD → 暂存区'), head, index],
            [revisionUri(root, '', '暂存区 → 工作区'), index, local]
          ]);
        }
      }
      await openDiff(root, file, data.staged ? state.headHash : file.status === '?' ? '' : ':index',
        data.staged ? ':index' : ':working', data.newWindow ? { preview: false } : undefined);
      if (data.newWindow) return vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
      return;
    }
    if (message.type === 'copy' && objectId.test(data.hash)) {
      return vscode.env.clipboard.writeText(data.hash);
    }
    if (message.type !== 'operation') throw new Error('未知操作。');
    if (operationRoots.has(root)) throw new Error('该仓库中已有 Git 操作正在运行。');
    operationRoots.add(root);
    try {
      const watchConflicts = integrationActions.has(data.action);
      const existing = watchConflicts ? await git(root, ['ls-files', '--unmerged', '-z']) : '';
      try {
        const result = await operate(root, data, nativeDiff);
        // Autostash restoration can leave conflicts even when Git exits successfully.
        if (watchConflicts && !result?.cancelled && await git(root, ['ls-files', '--unmerged', '-z'])) {
          return { conflicts: true };
        }
        return result;
      } catch (error) {
        logConsole(root, 'error', [error.stdout, error.stderr || error.message].filter(Boolean).join('\n'));
        if (watchConflicts && (!existing || data.action === 'conflictSkip' || data.action === 'conflictAbort')) {
          const conflicts = await git(root, ['ls-files', '--unmerged', '-z']).catch(() => '');
          if (conflicts && conflicts !== existing) return { conflicts: true };
          if (['cherryPick', 'revert'].includes(data.action) && await readIntegration(git, root)) {
            return { stopped: true, warning: '操作已暂停，可在冲突处理页继续、跳过或中止。\n' + (error.stderr || error.message) };
          }
        }
        throw error;
      }
    } finally {
      operationRoots.delete(root);
      const filesOnly = ['stage', 'unstage', 'stageEmpty', 'stageLines', 'unstageLines', 'rollbackLines',
        'rollbackChange', 'deleteChange', 'ignoreChange'].includes(data.action);
      surfaceEvents.fire({ event: 'changed', root, filesOnly });
    }
  }

  async function loadInlineDiff(root, state, filename, staged) {
    try {
      const diff = await readInlineDiff(git, root, state, filename, staged);
      if (diff) return { ...diff, headHash: state.headHash, token: randomBytes(12).toString('hex') };
    } catch (error) {
      if (!(error instanceof UnsupportedDiff) && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    }
  }

  async function diffIsCurrent(root, diff) {
    const [version, head] = await Promise.all([
      changeVersion(git, root, diff.path),
      git(root, ['rev-parse', '--verify', '-q', 'HEAD']).catch(error => {
        if (error.code === 1) return '';
        throw error;
      })
    ]);
    return diff.version === version && diff.headHash === head.trim();
  }

  async function findChangeFile(root, data) {
    return findChangeFileInState(await readChanges(git, root), data);
  }

  function findChangeFileInState(state, data) {
    const file = (data.staged ? state.staged : state.unstaged).find(item => item.path === data.path);
    if (!file) throw new Error('文件状态已变更。请刷新后重试。');
    return file;
  }

  async function selectedRef(root, id) {
    const { head, refs } = await readRepository(git, root);
    const ref = refs.find(item => item.id === id);
    if (!ref) throw new Error('这个分支或标签已不存在。');
    return { head, refs, ref };
  }

  async function conflictStages(root, filename) {
    if (typeof filename !== 'string' || !filename) throw new Error('请选择冲突文件。');
    const stages = await readConflictStages(git, root, filename);
    if (!stages.size) throw new Error('该文件的冲突已解决，请刷新工作台。');
    return stages;
  }

  async function operateConflict(root, data, runGit) {
    const integration = await readIntegration(git, root);
    if (['acceptLocal', 'acceptIncoming', 'markResolved'].includes(data.action)) {
      const paths = [...new Set(Array.isArray(data.paths) ? data.paths : [data.path])];
      if (!paths.length) throw new Error('请选择冲突文件。');
      const files = await Promise.all(paths.map(async filename => {
        const stages = await conflictStages(root, filename);
        requireSavedFile(path.join(root, filename));
        return { filename, stages };
      }));
      if (data.action === 'markResolved') return runGit(['add', '-A', '--', ...paths]);
      const stage = (data.action === 'acceptLocal') !== (integration === 'rebase') ? 2 : 3;
      const label = data.action === 'acceptLocal'
        ? (integration ? '接受我的版本' : '接受当前侧')
        : (integration ? '接受对方版本' : '接受传入侧');
      const target = paths.length === 1 ? '「' + paths[0] + '」' : paths.length + ' 个文件';
      if (!await confirm(label + '并覆盖' + target + '的当前结果？', label)) return cancelled;
      if (integration !== await readIntegration(git, root)) {
        throw new Error('确认期间冲突状态已变化，请刷新工作台。');
      }
      for (const { filename, stages } of files) {
        const current = await conflictStages(root, filename);
        if (JSON.stringify([...stages]) !== JSON.stringify([...current])) {
          throw new Error('确认期间「' + filename + '」的冲突状态已变化，请刷新工作台。');
        }
        requireSavedFile(path.join(root, filename));
      }
      for (const { filename, stages } of files) {
        const selected = stages.get(stage);
        if (!selected) {
          await runGit(['rm', '-f', '--', filename]);
        } else if (selected.mode === '160000') {
          await runGit(['update-index', '--cacheinfo', selected.mode, selected.hash, filename]);
        } else {
          await runGit(['checkout', stage === 2 ? '--ours' : '--theirs', '--', filename]);
          await runGit(['add', '--', filename]);
        }
      }
      return;
    }

    if (!integration || data.integration !== integration) throw new Error('Git 操作已变化，请刷新工作台。');
    const abort = data.action === 'conflictAbort';
    const skip = data.action === 'conflictSkip';
    const label = { rebase: '变基', merge: '合并', 'cherry-pick': '拣选', revert: '还原' }[integration];
    if (skip && integration === 'merge') throw new Error('合并时不能跳过提交。');
    if (abort || skip) {
      const choice = abort ? '中止' + label : '跳过当前提交';
      if (!await confirm(choice + '？', choice)) return cancelled;
      if (integration !== await readIntegration(git, root)) throw new Error('确认期间 Git 操作已变化，请刷新工作台。');
    } else if ((await git(root, ['ls-files', '--unmerged', '-z'])).length) {
      throw new Error('请先解决所有冲突。');
    }
    return runGit([integration, abort ? '--abort' : skip ? '--skip' : '--continue'],
      { env: { GIT_EDITOR: integration === 'rebase' ? rebaseEditor : 'true' } });
  }

  async function remoteRef(root, id) {
    const remotes = (await git(root, ['remote'])).trim().split('\n').sort((left, right) => right.length - left.length);
    const name = id.slice('refs/remotes/'.length);
    const remote = remotes.find(item => item && name.startsWith(item + '/'));
    if (!remote) throw new Error('找不到这个分支的远程仓库。');
    return [remote, name.slice(remote.length + 1)];
  }

  function requireHash(hash) {
    if (!objectId.test(hash)) throw new Error('提交哈希无效。');
    return hash;
  }

  async function resolveCommit(root, revision) {
    return (await git(root, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])).trim();
  }

  async function chooseParent(detail, title, requested) {
    if (detail.parents.length < 2) return 0;
    if (requested !== undefined) {
      if (!Number.isInteger(requested) || !detail.parents[requested]) throw new Error('所选父提交无效。');
      return requested;
    }
    const item = await vscode.window.showQuickPick(detail.parents.map((parent, index) => ({
      label: '父提交 ' + (index + 1), description: parent, index
    })), { title: title + ' · ' + detail.hash.slice(0, 8), placeHolder: '请选择合并提交的基准父版本' });
    return item?.index;
  }

  async function chooseCommitRelative(root, hash, child) {
    const hashes = child ? await findCommitChildren(git, root, hash) : (await readCommitMetadata(git, root, hash)).parents;
    if (!hashes.length) {
      await vscode.window.showInformationMessage('没有找到' + (child ? '可达的子提交。' : '父提交。'));
      return;
    }
    if (hashes.length === 1) return hashes[0];
    const choices = await Promise.all(hashes.map(async (target, index) => ({
      label: (child ? '子提交 ' : '父提交 ') + (index + 1) + ' · ' + target.slice(0, 8),
      description: (await git(root, ['show', '-s', '--no-show-signature', '--format=%s', target, '--'])).trim(),
      target
    })));
    return (await vscode.window.showQuickPick(choices, { title: child ? '选择子提交' : '选择父提交' }))?.target;
  }

  async function compareWorking(root, revision, name) {
    const { before, after, files } = await readComparison(git, root, revision, true);
    const title = name + ' → 工作区';
    if (!files.length) {
      await vscode.window.showInformationMessage(title + ' · 文件内容相同');
      return;
    }
    const selected = await vscode.window.showQuickPick(files.map(file => ({
      label: file.path, description: file.status, detail: file.previous, file
    })), { title, placeHolder: '选择文件查看差异' });
    if (selected) return openDiff(root, selected.file, before, after);
  }

  async function commitEligibility(root, hash) {
    const state = await readRepository(git, root);
    const branch = state.head === 'HEAD' ? undefined : state.refs.find(ref => ref.id === 'refs/heads/' + state.head);
    const head = state.headHash;
    const inHistory = Boolean(head) && await git(root, ['merge-base', '--is-ancestor', hash, head]).then(
      () => true, error => { if (error.code === 1) return false; throw error; });
    const operationPaths = (await git(root, ['rev-parse', '--git-path', 'MERGE_HEAD', '--git-path', 'CHERRY_PICK_HEAD',
      '--git-path', 'REVERT_HEAD', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply', '--git-path', 'sequencer',
      '--git-path', 'BISECT_START'])).trimEnd().split('\n');
    const ongoing = (await Promise.all(operationPaths.map(async file => {
      try {
        await fs.stat(path.resolve(root, file));
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    }))).some(Boolean) || state.unstaged.some(file => file.status === 'U');
    const published = hash === head && Boolean(branch) &&
      Boolean((await git(root, ['for-each-ref', '--contains=' + hash, '--format=%(refname)', 'refs/remotes'])).trim());
    const rewrite = !ongoing && Boolean(branch) && hash === head && !published;
    return {
      head, branch: branch?.name, cherryPick: Boolean(head) && !ongoing && !inHistory,
      interactiveRebase: Boolean(branch) && inHistory && !ongoing,
      revert: Boolean(head) && !ongoing, reset: Boolean(branch) && !ongoing && head !== hash,
      undo: rewrite && !state.staged.length && state.unstaged.every(file => file.status === '?'),
      reword: rewrite
    };
  }

  function logConsole(root, kind, value) {
    const text = value?.toString().trim();
    if (!text) return;
    const entry = { time: new Date().toISOString(), kind, text: text.slice(0, 16000) };
    if (!consoleEntries.has(root)) consoleEntries.set(root, []);
    const entries = consoleEntries.get(root);
    entries.push(entry);
    if (entries.length > 250) entries.shift();
    surfaceEvents.fire({ event: 'console', root, entry });
    output.appendLine(entry.text);
  }

  async function updateBranch(root, ref, current, runGit) {
    const [remote, name] = await remoteRef(root, ref.upstream);
    if (current) {
      const method = vscode.workspace.getConfiguration('gitWorkbench', vscode.Uri.file(root)).get('updateMethod');
      const strategy = method === 'rebase' ? ['--rebase'] : ['--no-rebase', '--no-edit'];
      return runGit(['pull', ...strategy, '--autostash', '--', remote, name]);
    }

    const listing = await git(root, ['worktree', 'list', '--porcelain', '-z']);
    const linked = listing.split('\0\0').map(entry => entry.split('\0'))
      .filter(fields => fields.includes('branch ' + ref.id))
      .map(fields => fields[0].slice('worktree '.length));
    if (!linked.length) return runGit(['fetch', '--no-tags', '--', remote, 'refs/heads/' + name + ':' + ref.id]);

    await runGit(['fetch', '--no-tags', '--', remote, 'refs/heads/' + name]);
    const incoming = await resolveCommit(root, 'FETCH_HEAD');
    let diverged = false;
    for (const worktree of linked) {
      if ((await git(worktree, ['rev-parse', '--symbolic-full-name', 'HEAD'])).trim() !== ref.id) {
        throw new Error('工作树中的分支已切换，请重新更新。');
      }
      const [ahead, behind] = (await git(worktree, ['rev-list', '--left-right', '--count', 'HEAD...' + incoming])).trim()
        .split(/\s+/).map(Number);
      if (ahead && behind) {
        diverged = true;
        vscode.window.showWarningMessage(ref.name + ' 在关联工作树中已分叉，请在该工作树中更新。', '打开工作树')
          .then(choice => { if (choice) return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(worktree), true); })
          .then(undefined, error => vscode.window.showErrorMessage(error.message));
        continue;
      }
      await runGit(['merge', '--ff-only', '--no-autostash', '--', incoming], undefined, worktree);
    }
    if (diverged) return { warning: '关联工作树中的分支已分叉，未完成更新。' };
  }

  async function operateBranch(root, data, runGit) {
    const run = (...args) => runGit(args);
    const { head, refs, ref } = await selectedRef(root, data.ref);
    const current = ref.type === 'heads' && ref.name === head;
    if (data.action === 'switch') {
      if (current) return { warning: '已在当前分支，无需操作。' };
      if (ref.type === 'heads') return run('switch', '--no-guess', '--', ref.name);
      if (ref.type === 'tags') return run('switch', '--detach', '--', ref.id);
      const tracking = refs.find(item => item.type === 'heads' && item.upstream === ref.id);
      return tracking ? run('switch', '--no-guess', '--', tracking.name) : run('switch', '--track', '--', ref.id);
    }
    if (data.action === 'rename' && ref.type === 'heads') {
      const name = await vscode.window.showInputBox({ title: '重命名本地分支', value: ref.name });
      if (name && name !== ref.name) return run('branch', '-m', '--', ref.name, name);
      return cancelled;
    }
    if (data.action === 'delete') {
      if (current) throw new Error('请先切换到其他分支。');
      if (!await confirm('删除 ' + ref.name + '？' + (ref.type === 'remotes' ? ' 此操作会删除远程仓库上的分支。' : ''), '删除')) return cancelled;
      if (ref.type === 'heads') return run('branch', '-d', '--', ref.name);
      if (ref.type === 'tags') return run('tag', '-d', '--', ref.name);
      const [remote, name] = await remoteRef(root, ref.id);
      return run('push', '--delete', '--', remote, name);
    }
    if (data.action === 'merge' || data.action === 'rebase') {
      if (current) return { warning: '已在当前分支，无需操作。' };
      const merge = data.action === 'merge';
      const label = merge ? '合并' : '变基';
      const message = merge ? '将 ' + ref.name + ' 合并到当前分支？' : '将当前分支变基到 ' + ref.name + '？';
      if (await confirm(message, label)) return merge
        ? run('merge', '--no-edit', '--autostash', '--', ref.id) : run('rebase', '--autostash', '--', ref.id);
      return cancelled;
    }
    if (data.action === 'checkoutRebase' && ref.type === 'heads' && !current && head !== 'HEAD') {
      if (await confirm('切换到 ' + ref.name + ' 并变基到 ' + head + '？', '切换并变基')) {
        return run('rebase', '--autostash', '--', 'refs/heads/' + head, ref.name);
      }
      return cancelled;
    }
    if (data.action === 'worktree') {
      const [folder] = await vscode.window.showOpenDialog({
        title: '选择新工作树的空目录', canSelectFiles: false, canSelectFolders: true
      }) || [];
      if (folder) return ref.type === 'heads'
        ? run('worktree', 'add', '--', folder.fsPath, ref.name)
        : run('worktree', 'add', '--detach', '--', folder.fsPath, ref.id);
      return cancelled;
    }
    if (data.action === 'updateRef') {
      if (ref.type !== 'heads' || !ref.upstream?.startsWith('refs/remotes/')) {
        throw new Error('请选择跟踪远程上游的本地分支。');
      }
      return updateBranch(root, ref, current, runGit);
    }
    if (data.action === 'fetchRef' || data.action === 'pullRef' || data.action === 'pullRefRebase') {
      const [remote, name] = await remoteRef(root, ref.type === 'remotes' ? ref.id : ref.upstream);
      if (data.action === 'fetchRef') return run('fetch', '--', remote, name);
      if (await confirm('将 ' + remote + '/' + name + ' 拉取到当前分支？', '拉取')) {
        const strategy = data.action === 'pullRefRebase' ? ['--rebase'] : ['--no-rebase', '--no-edit'];
        return run('pull', ...strategy, '--autostash', '--', remote, name);
      }
      return cancelled;
    }
    throw new Error('这个操作不适用于所选引用。');
  }

  async function previewPush(root, ref) {
    pendingPush = undefined;
    const target = await resolvePush(git, root, ref, remotes => vscode.window.showQuickPick(remotes, { title: '选择推送远程' }));
    if (!target) return cancelled;
    const outgoing = await readOutgoing(git, root, target);
    const token = randomBytes(16).toString('hex');
    const { branch, remote, destination, hash, setup, before } = target;
    pendingPush = { token, root, ref, target, allowed: !outgoing.diverged && (outgoing.commits.length || !before || setup) };
    return { pushPreview: { token, branch, remote, destination, hash, setup, before, ...outgoing } };
  }

  async function lookupStash(root, hash) {
    if (!objectId.test(hash)) throw new Error('快照哈希无效。');
    const entry = (await readStashes(git, root)).find(stash => stash.hash === hash);
    if (!entry) throw new Error('这个快照已删除或不在当前仓库中。');
    return entry;
  }

  async function operateStash(root, data, runGit) {
    if (data.action === 'shelve' || data.action === 'stash' || data.action === 'stashChange') {
      const shelf = data.action === 'shelve';
      const single = data.action === 'stashChange';
      const label = shelf ? '搁置所选改动' : single ? '将文件保存到 Git Stash' : '保存 Git Stash';
      const name = (await vscode.window.showInputBox({
        title: label, prompt: '输入快照名称', value: shelf ? '搁置改动' : '工作区快照'
      }))?.trim();
      if (!name) return cancelled;
      const state = await readRepository(git, root);
      if (single) {
        const file = findChangeFileInState(state, data);
        if (file.status === 'U' || state.unstaged.some(item => item.path === file.path && item.status === 'U')) {
          throw new Error('请先解决文件冲突。');
        }
        const changes = [...state.staged, ...state.unstaged].filter(item => item.path === file.path);
        const paths = [...new Set(changes.flatMap(stagingPaths))];
        for (const filename of paths) requireSavedFile(path.join(root, filename));
        await runGit(['stash', 'push', '--include-untracked', '-m', name, '--',
          ...paths.map(filename => ':(literal)' + filename)], { literalPaths: false });
        if (state.staged.some(item => !paths.includes(item.path))) {
          void vscode.window.showWarningMessage('其他文件的暂存内容也可能写入 Git Stash，并仍保留在暂存区。');
        }
        return;
      }
      if (!shelf) return runGit(['stash', 'push', '--include-untracked', '-m', name], { literalPaths: false });
      const paths = new Set(Array.isArray(data.paths) ? data.paths : []);
      const selected = [...state.staged, ...state.unstaged].filter(file => file.status !== '?' && paths.has(file.path));
      if (!selected.length) throw new Error('请勾选要搁置的已跟踪文件。');
      if (selected.some(file => file.status === 'U')) throw new Error('解决选中文件的冲突后再搁置。');
      const pathspec = [...new Set(selected.flatMap(stagingPaths))];
      return runGit(['stash', 'push', '-m', shelfMessage(name, pathspec), '--',
        ...pathspec.map(file => ':(literal)' + file)], { literalPaths: false });
    }
    let stash = await lookupStash(root, data.hash);
    if (data.action === 'applyStash') {
      if (!stash.shelf) return runGit(['stash', 'apply', '--index', stash.hash], { literalPaths: false });
      logConsole(root, 'command', 'Git · 按文件恢复搁置「' + stash.name + '」');
      await restoreShelf(git, root, stash);
      logConsole(root, 'output', '已恢复搁置，快照已保留');
      return;
    }
    if (await confirm('删除快照「' + stash.name + '」？', '删除')) {
      stash = await lookupStash(root, data.hash);
      return runGit(['stash', 'drop', stash.selector]);
    }
    return cancelled;
  }

  async function operate(root, data, nativeDiff) {
    const runGit = (args, options, targetRoot = root) => {
      logConsole(root, 'command', (targetRoot === root ? '$ git ' : targetRoot + ' · $ git ') +
        args.map(arg => /\s|["']/.test(arg) ? JSON.stringify(arg) : arg).join(' '));
      return git(targetRoot, args, { ...options, onOutput: (stdout, stderr) => logConsole(root, 'output', [stdout, stderr].filter(Boolean).join('\n')) });
    };
    const run = (...args) => runGit(args);
    if (data.action === 'interactiveRebase') {
      const warning = data.published ? '所选提交已存在于远程跟踪分支，重写后可能无法正常推送。' : '';
      const dropped = data.entries.filter(entry => entry.action === 'drop').length;
      const summary = '将改写 ' + data.branch.slice('refs/heads/'.length) + ' 上的历史，共 ' + data.entries.length +
        ' 条提交' + (dropped ? '，丢弃 ' + dropped + ' 条' : '') + '。';
      if (!await confirm(summary + warning + '确认开始交互式变基？', '开始变基')) return cancelled;
      return runInteractiveRebase(git, root, data, runGit);
    }
    if (['acceptLocal', 'acceptIncoming', 'markResolved', 'conflictContinue', 'conflictSkip', 'conflictAbort'].includes(data.action)) {
      return operateConflict(root, data, runGit);
    }
    if (['shelve', 'stash', 'stashChange', 'applyStash', 'dropStash'].includes(data.action)) return operateStash(root, data, runGit);
    if ((nativeDiff || mode === 'change') && ['stageLines', 'unstageLines', 'rollbackLines'].includes(data.action)) {
      const rollback = data.action === 'rollbackLines';
      const diff = nativeDiff || view.diff;
      if (!diff || data.token !== diff.token) throw new Error('文件已变化，请重新勾选。');
      const filename = path.join(root, diff.path);
      requireSavedFile(filename);
      const included = new Set(diff.included);
      const ids = data.ids.filter(id => included.has(id) === (data.action === 'unstageLines'));
      if (!ids.length) throw new Error('所选改动已变化，请刷新后重试。');
      if (rollback) {
        if (!diff.canRollback) throw new Error('此版本不能回滚。');
        if (!await confirm('回滚「' + diff.path + '」中选中的 ' + ids.length + ' 行未暂存改动？', '回滚')) return cancelled;
      }
      if (!await diffIsCurrent(root, diff)) throw new Error('文件或暂存内容已变化，请重新勾选。');
      const input = selectedPatch(diff, ids, data.action !== 'stageLines', rollback ? undefined : included);
      requireSavedFile(filename);
      await runGit(['apply', '--whitespace=nowarn', ...(rollback ? [] : ['--cached']), '-'], { input });
      if (rollback) {
        view.diff = undefined;
        return { reload: true };
      }
      for (const id of ids) {
        if (data.action === 'stageLines') included.add(id);
        else included.delete(id);
      }
      diff.included = [...included];
      diff.version = await changeVersion(git, root, diff.path);
      return { included: diff.included };
    }
    if (data.action === 'ignoreChange') {
      const file = await findChangeFile(root, { path: data.path });
      if (file.status !== '?') throw new Error('只有未跟踪的文件可以添加到 .gitignore。');
      await ignoreWorkingFile(root, file.path);
      logConsole(root, 'output', '已将「' + file.path + '」添加到 .gitignore');
      return;
    }
    if (data.action === 'stageEmpty') {
      const file = await findChangeFile(root, { path: data.path });
      if (file.status !== '?') throw new Error('只有未跟踪的文件可以暂存为空文件。');
      const emptyBlob = (await runGit(['hash-object', '-w', '--stdin'], { input: '' })).trim();
      return run('update-index', '--add', '--cacheinfo', '100644,' + emptyBlob + ',' + file.path);
    }
    if (data.action === 'deleteChange') {
      const file = await findChangeFile(root, data);
      const filename = path.join(root, file.path);
      const entry = await fs.lstat(filename);
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('只能删除文件或符号链接。');
      requireSavedFile(filename);
      if (!await confirm('将「' + file.path + '」移到废纸篓？已暂存的内容会保留。', '移到废纸篓')) return cancelled;
      const current = await findChangeFile(root, data);
      const currentEntry = await fs.lstat(filename);
      if (file.status !== current.status || entry.dev !== currentEntry.dev || entry.ino !== currentEntry.ino ||
          entry.ctimeMs !== currentEntry.ctimeMs) {
        throw new Error('确认期间文件已变更。请刷新后重试。');
      }
      requireSavedFile(filename);
      await vscode.workspace.fs.delete(vscode.Uri.file(filename), { recursive: false, useTrash: true });
      logConsole(root, 'output', '已将「' + file.path + '」移到废纸篓');
      return;
    }
    if (data.action === 'rollbackChange') {
      const selection = { path: data.path };
      const file = await findChangeFile(root, selection);
      if (!['M', 'D', 'T'].includes(file.status)) throw new Error('此文件不能回滚未暂存改动。');
      requireSavedFile(path.join(root, file.path));
      const version = await changeVersion(git, root, file.path);
      if (!await confirm('回滚「' + file.path + '」的未暂存改动？已暂存的内容会保留。', '回滚')) return cancelled;
      const current = await findChangeFile(root, selection);
      if (current.status !== file.status || version !== await changeVersion(git, root, current.path)) {
        throw new Error('确认期间文件或暂存内容已变更，已停止回滚。请刷新后重试。');
      }
      requireSavedFile(path.join(root, current.path));
      return run('restore', '--worktree', '--', current.path);
    }
    if (data.action === 'stage' || data.action === 'unstage') {
      const state = await readChanges(git, root);
      const stage = data.action === 'stage';
      const files = stage ? state.unstaged : state.staged;
      const selected = Array.isArray(data.paths) ? files.filter(file => data.paths.includes(file.path))
        : data.path === undefined ? files : files.filter(file => file.path === data.path);
      if (!selected.length) throw new Error('这些文件的状态已变更。请刷新后重试。');
      const paths = [...new Set(selected.flatMap(stagingPaths))];
      return stage ? run('add', '-A', '--', ...paths) : run('reset', '-q', '--', ...paths);
    }
    if (data.action === 'commit') {
      if (await readIntegration(git, root)) throw new Error('请在冲突处理页继续或中止当前操作。');
      if (typeof data.message !== 'string' || !data.message.trim()) throw new Error('请输入提交说明。');
      if (data.amend && !await confirm('修正上一条提交？提交哈希会改变。', '修正提交')) return cancelled;
      await run('commit', ...(data.amend ? ['--amend'] : []), '-m', data.message.trim());
      if (!data.push) return { committed: true };
      try {
        const push = await previewPush(root);
        if (push.cancelled) return { committed: true, warning: '提交成功，已取消推送。' };
        return { committed: true, ...push };
      } catch (error) {
        return { committed: true, pushError: error.stderr?.toString().trim() || error.message };
      }
    }
    if (data.action === 'push' || data.action === 'pushRef') {
      if (!data.token) return previewPush(root, data.action === 'pushRef' ? data.ref : undefined);
      const preview = pendingPush;
      pendingPush = undefined;
      if (!preview?.allowed || preview.token !== data.token || preview.root !== root) throw new Error('请重新打开推送预览。');
      const target = await resolvePush(git, root, preview.ref, () => preview.target.remote);
      if (JSON.stringify(target) !== JSON.stringify(preview.target)) throw new Error('分支或推送目标已变化，请重新预览。');
      const { remote, source, destination, setup } = target;
      const refspec = source + ':refs/heads/' + destination;
      const repo = repositories.get(root);
      if (!repo) return run('push', ...(setup ? ['--set-upstream'] : []), '--', remote, refspec);
      logConsole(root, 'command', 'VS Code Git · 推送 ' + refspec + ' → ' + remote);
      await repo.push(remote, refspec, setup);
      logConsole(root, 'output', '操作完成');
      return;
    }
    if (['switch', 'merge', 'rebase', 'checkoutRebase', 'rename', 'delete', 'worktree', 'fetchRef', 'pullRef',
      'pullRefRebase', 'updateRef'].includes(data.action)) return operateBranch(root, data, runGit);
    if (data.action === 'index') return run('commit-graph', 'write', '--reachable');
    if (data.action === 'fetchAll') return run('fetch', '--all');
    if (data.action === 'branch' || data.action === 'branchFromCommit') {
      const fromCommit = data.action === 'branchFromCommit';
      if (fromCommit) requireHash(data.hash);
      const name = await vscode.window.showInputBox({
        title: fromCommit ? '从 ' + data.hash.slice(0, 8) + ' 新建分支' : '创建并切换分支', prompt: '输入新分支名'
      });
      if (!name) return cancelled;
      if (data.hash && !objectId.test(data.hash)) throw new Error('提交哈希无效。');
      const from = data.ref && data.ref !== 'HEAD' ? (await selectedRef(root, data.ref)).ref.id : data.hash;
      if (fromCommit) {
        const mode = await vscode.window.showQuickPick(['创建分支', '创建并切换分支'], { title: name + ' · ' + data.hash.slice(0, 8) });
        if (!mode) return cancelled;
        if (mode === '创建分支') return run('branch', '--', name, from);
      }
      return run('switch', '-c', name, '--', ...(from ? [from] : []));
    }
    if (['checkoutCommit', 'tagCommit', 'cherryPick', 'revert', 'reset', 'undo', 'reword'].includes(data.action)) {
      const hash = requireHash(data.hash);
      const short = hash.slice(0, 8);
      if (data.action === 'checkoutCommit') {
        if (await confirm('检出 ' + short + '？这会进入分离 HEAD 状态。', '检出')) {
          return run('switch', '--detach', '--', hash);
        }
        return cancelled;
      }
      if (data.action === 'tagCommit') {
        const name = (await vscode.window.showInputBox({ title: '在 ' + short + ' 创建标签', prompt: '输入标签名' }))?.trim();
        if (name) return run('tag', '--', name, hash);
        return cancelled;
      }
      const initial = await commitEligibility(root, hash);
      if (!initial[data.action]) throw new Error('当前仓库状态不允许对此提交执行该操作。');
      const detail = await readCommitMetadata(git, root, hash);
      let args, label, description;
      if (data.action === 'cherryPick' || data.action === 'revert') {
        label = data.action === 'cherryPick' ? '拣选提交' : '还原提交';
        if (data.hashes) {
          args = await batchArguments(git, root, data.action, data.hashes);
          if (hash !== data.hashes[0]) throw new Error('所选提交已变化。');
          description = ' 等 ' + data.hashes.length + ' 个提交，按' +
            (data.action === 'cherryPick' ? '从旧到新' : '从新到旧') + '的顺序执行';
        } else {
          const index = await chooseParent(detail, label, data.parentIndex);
          if (index === undefined) return cancelled;
          const merge = detail.parents.length > 1;
          const parent = merge ? ['-m', String(index + 1)] : [];
          args = [data.action === 'cherryPick' ? 'cherry-pick' : 'revert', '--no-edit', ...parent, hash];
          description = merge ? ' · 父提交 ' + (index + 1) + '（' + detail.parents[index].slice(0, 8) + '）' : '';
        }
      } else if (data.action === 'reset') {
        const mode = await vscode.window.showQuickPick([
          { label: 'Soft', description: '移动分支，保留暂存区和工作区', flag: '--soft' },
          { label: 'Mixed', description: '移动分支并重置暂存区，保留工作区', flag: '--mixed' },
          { label: 'Hard', description: '重置暂存区和工作区，可能丢失本地改动', flag: '--hard' },
          { label: 'Keep', description: '保留本地修改，遇到冲突时取消', flag: '--keep' }
        ], { title: '将 ' + initial.branch + ' 重置到 ' + short });
        if (!mode) return cancelled;
        args = ['reset', mode.flag, hash, '--'];
        label = '重置分支';
        description = ' · ' + mode.label + ' · ' + mode.description;
      } else if (data.action === 'undo') {
        if (detail.parents.length !== 1) throw new Error('撤销最新提交需要恰好一个父提交。');
        args = ['reset', '--mixed', detail.parents[0], '--'];
        label = '撤销最新提交';
        description = ' · 改动将保留在工作区';
      } else {
        if (typeof data.message !== 'string' || !data.message.trim() || data.message === detail.message) return cancelled;
        args = ['commit', '--amend', '--only', '-F', '-'];
        label = '修改提交说明';
        description = ' · 提交哈希将改变';
      }
      if (!await confirm(label + ' ' + short + (initial.branch ? ' · ' + initial.branch : '') + description + '？', label)) return cancelled;
      const current = await commitEligibility(root, hash);
      if (!current[data.action] || current.head !== initial.head || current.branch !== initial.branch) {
        throw new Error('确认期间仓库状态已变化，请重新选择提交。');
      }
      return runGit(args, data.action === 'reword' ? { input: data.message } : undefined);
    }
    if (!['fetch', 'pull'].includes(data.action)) throw new Error('未知 Git 操作。');
    if (data.action === 'pull') {
      const { head, refs } = await readRepository(git, root);
      const current = refs.find(ref => ref.id === 'refs/heads/' + head);
      if (current?.upstream?.startsWith('refs/remotes/')) return updateBranch(root, current, true, runGit);
    }
    const repo = repositories.get(root);
    if (repo) {
      logConsole(root, 'command', 'VS Code Git · ' + data.action);
      await repo[data.action]();
      logConsole(root, 'output', '操作完成');
      return;
    }
    return run(data.action);
  }

  subscriptions.push(webview.onDidReceiveMessage(async message => {
    try {
      const result = await request(message);
      await webview.postMessage({ id: message.id, result });
    } catch (error) {
      const detail = error.stderr?.toString().trim() || error.message || String(error);
      output.appendLine(detail);
      await webview.postMessage({ id: message.id, error: detail });
    }
  }));
  subscriptions.push(panel.onDidDispose(() => {
    clearTimeout(changedTimer);
    if (mode !== 'file' && mode !== 'change') shared.states.clear();
    for (const listener of [...subscriptions, ...repoListeners.values()]) listener.dispose();
  }));

  webview.html = renderPage(webview, extensionUri, mode);
  return nextView => {
    view = nextView;
    if (ready) webview.postMessage({ event: 'view', view });
  };
}

function isUnsaved(filename) {
  return vscode.workspace.textDocuments.some(document =>
    document.isDirty && document.uri.scheme === 'file' && document.uri.fsPath === filename);
}

function requireSavedFile(filename) {
  if (isUnsaved(filename)) {
    throw new Error('请先保存「' + path.basename(filename) + '」中的编辑，再重试。');
  }
}

async function ignoreWorkingFile(root, file) {
  if (/[\r\n]/.test(file)) throw new Error('.gitignore 无法按文件名忽略含换行的路径。');
  const filename = path.join(root, '.gitignore');
  requireSavedFile(filename);
  const pattern = '/' + file.replace(/[\\*?[\] ]/g, '\\$&');
  const handle = await fs.open(filename, fsFlags.O_APPEND | fsFlags.O_CREAT | fsFlags.O_RDWR | (fsFlags.O_NOFOLLOW ?? 0));
  try {
    const { size } = await handle.stat();
    const tail = Buffer.alloc(2);
    const { bytesRead } = await handle.read(tail, 0, tail.length, Math.max(0, size - tail.length));
    const endsWithNewline = tail[bytesRead - 1] === 10;
    const newline = endsWithNewline && tail[bytesRead - 2] === 13 ? '\r\n' : '\n';
    await handle.appendFile((size && !endsWithNewline ? newline : '') + pattern + newline);
  } finally {
    await handle.close();
  }
}

async function confirm(message, action) {
  return await vscode.window.showWarningMessage(message, { modal: true }, action) === action;
}

function revisionUri(root, revision, file) {
  return vscode.Uri.from({
    scheme,
    path: '/' + path.basename(file),
    query: JSON.stringify({ root, revision: revision === ':index' ? ':' : revision || '', file })
  });
}

async function openDiff(root, file, before, after, options) {
  const leftPath = file.previous || file.path;
  const left = revisionUri(root, file.status === 'A' || file.status === '?' ? '' : before, leftPath);
  const working = after === ':working' && file.status !== 'D';
  const right = working ? vscode.Uri.file(path.join(root, file.path))
    : revisionUri(root, file.status === 'D' ? '' : after === ':working' ? '' : after, file.path);
  if (!working && after === ':index') {
    // Open index snapshots under a fresh URI after each index change.
    const snapshot = Date.now().toString();
    return vscode.commands.executeCommand('vscode.diff', left, right.with({ fragment: snapshot }), file.path, options);
  }
  return vscode.commands.executeCommand('vscode.diff',
    before === ':index' ? left.with({ fragment: Date.now().toString() }) : left, right, file.path, options);
}

function renderPage(webview, extensionUri, mode) {
  const nonce = randomBytes(18).toString('base64');
  const resource = name => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <title>Git Workbench</title>
  <link rel="stylesheet" href="${resource('workbench.css')}">
</head>
<body class="surface-${mode}">
  <header class="toolbar">
    <h1>Git Workbench</h1>
    <label class="repo-label"><span class="sr-only">仓库</span><select id="repos"></select></label>
    <span id="head" class="head"></span>
    <div class="dock-actions">
      <button id="openDock">底部全宽日志</button>
    </div>
    <div class="remote-actions">
      <button data-action="fetch">获取</button><button data-action="pull">拉取</button>
      <button data-action="push">推送</button><button id="refresh" title="刷新工作台">刷新</button>
    </div>
  </header>
  <div class="tabs" aria-label="工作台视图">
    <button id="historyTab" aria-pressed="true">提交历史</button>
    <button id="changesTab" aria-pressed="false">工作区改动 <span id="changeCount" class="count"></span></button>
    <button id="conflictsTab" aria-pressed="false" hidden>冲突处理 <span id="conflictCount" class="count"></span></button>
    <button id="shelfTab" aria-pressed="false">搁置 / Stash</button>
    <button id="comparisonTab" aria-pressed="false" hidden>分支比较</button>
    <button id="closeComparison" aria-label="关闭分支比较" title="关闭分支比较" hidden>×</button>
    <button id="consoleTab" aria-pressed="false">控制台</button>
  </div>
  <div id="notice" role="status" hidden><span></span><button title="关闭消息" aria-label="关闭消息">×</button></div>
  <div id="empty" class="empty" hidden></div>
  <main id="changeDiff" hidden>
    <div class="diff-toolbar">
      <span id="diffPath"></span>
      <span id="diffSummary" role="status"></span>
      <button id="prevBlock" title="上一处改动" aria-label="上一处改动">↑</button>
      <button id="nextBlock" title="下一处改动" aria-label="下一处改动">↓</button>
      <button id="nativeDiff">原生差异</button>
      <button id="reloadDiff">刷新</button>
    </div>
    <div id="diffHead" class="diff-grid">
      <span id="diffLeft"></span>
      <input id="includeAll" type="checkbox" aria-label="暂存或取消暂存全部代码块">
      <span id="diffRight"></span>
    </div>
    <div id="diffRows"></div>
  </main>
  <main id="fileHistory" hidden>
    <div class="workflow-bar"><strong id="historyPath"></strong><button id="moreHistory">加载更多</button></div>
    <div id="historyEntries" class="workflow-body"></div>
  </main>
  <main id="history" class="history" hidden>
    <aside class="refs" aria-label="分支与标签">
      <div id="branchTools" class="icon-tools branch-tools" role="toolbar" aria-label="分支操作"></div>
      <div class="ref-content">
        <input id="refSearch" type="search" placeholder="分支或标签" aria-label="筛选分支或标签">
        <div id="refList"></div>
      </div>
    </aside>
    <div class="log">
      <div class="log-toolbar">
        <form id="filters" class="filters">
          <div class="search-box">
            <input name="query" type="search" placeholder="提交文本或哈希" aria-label="提交文本或哈希">
            <button id="regexSearch" type="button" aria-label="正则表达式" title="正则表达式" aria-pressed="false">.*</button>
            <button id="caseSearch" type="button" aria-label="区分大小写" title="区分大小写" aria-pressed="false">Aa</button>
          </div>
          <div class="extra-filters">
            <select id="branchFilter" aria-label="分支筛选"></select>
            <input name="author" type="search" placeholder="作者" aria-label="作者">
            <input name="path" type="search" placeholder="文件或目录" aria-label="仓库相对路径">
            <button id="dateFilter" type="button" aria-label="按日期筛选" aria-haspopup="menu">日期</button>
            <input name="since" type="hidden"><input name="until" type="hidden">
            <button type="submit">筛选</button><button type="reset" title="重置筛选">重置</button>
          </div>
        </form>
        <div id="logTools" class="icon-tools log-tools" role="toolbar" aria-label="日志操作"></div>
      </div>
      <div id="batchTools" class="workflow-bar" hidden></div>
      <div id="logScroll" class="log-scroll">
        <div id="logHeader" class="log-columns table-head" aria-hidden="true">
          <span>图</span><span>提交</span><span class="author-column">作者</span><span class="date-column">日期</span><span class="hash-column">哈希</span>
        </div>
        <div id="commits" aria-label="提交列表"></div>
        <button id="loadMore" hidden>加载更多</button>
      </div>
    </div>
    <section class="inspector" aria-label="提交详情">
      <div class="inspector-files">
        <div class="panel-title"><span id="fileTitle">变更文件</span><button id="groupFiles" type="button" aria-pressed="true">按目录</button></div>
        <select id="parents" aria-label="选择对比的父提交" hidden></select>
        <div id="commitFiles"></div>
      </div>
      <div id="commitInfo"></div>
    </section>
  </main>
  <main id="comparison" class="comparison" hidden>
    <div class="comparison-toolbar">
      <span id="comparisonDirection"></span>
      <button id="swapBranches">交换分支</button>
    </div>
    <div class="comparison-log">
      <div class="comparison-heading">独有提交</div>
      <div id="comparisonCommits"></div>
      <button id="comparisonMore" hidden>加载更多</button>
    </div>
    <section class="comparison-inspector" aria-label="比较文件">
      <div class="comparison-toolbar">
        <button id="comparisonCommitFiles" aria-pressed="true">提交改动</button>
        <button id="comparisonAllFiles" aria-pressed="false">全部文件差异</button>
      </div>
      <select id="comparisonParents" aria-label="选择对比的父提交" hidden></select>
      <div id="comparisonFiles"></div>
    </section>
  </main>
  <main id="changes" class="changes" hidden>
    <div class="change-toolbar">
      <button id="stageSelected">暂存所选</button>
      <button id="shelveSelected">搁置所选</button>
      <button id="stashAll">保存 Stash</button>
    </div>
    <section id="changeLists" class="change-lists" aria-label="工作区改动文件"></section>
    <form id="commitForm">
      <label for="message" class="panel-title">提交到当前分支</label>
      <label class="amend-control"><input id="amendCommit" type="checkbox"> 修正上一条提交</label>
      <textarea id="message" placeholder="输入提交说明" required></textarea>
      <div class="commit-actions"><button type="submit" class="primary">提交暂存</button><button type="submit" value="push">提交并推送</button></div>
    </form>
  </main>
  <main id="conflicts" class="conflicts" hidden>
    <div class="conflict-toolbar">
      <strong id="conflictTitle"></strong>
      <div class="conflict-actions">
        <button id="continueConflict" class="primary">继续</button>
        <button id="skipConflict">跳过提交</button>
        <button id="abortConflict">中止</button>
      </div>
    </div>
    <div class="conflict-body">
      <section class="conflict-files" aria-label="冲突文件">
        <div class="panel-title">冲突文件</div>
        <select id="conflictFiles" multiple aria-label="选择冲突文件"></select>
      </section>
      <section class="conflict-detail" aria-label="文件处理">
        <strong id="conflictFile"></strong>
        <p id="conflictHint"></p>
        <div class="conflict-actions">
          <button id="manualConflict" class="primary">手动解决…</button>
          <button id="acceptLocal">接受我的版本</button>
          <button id="acceptIncoming">接受对方版本</button>
          <button id="markResolved">标记为已解决</button>
        </div>
      </section>
    </div>
  </main>
  <main id="shelf" class="shelf" hidden>
    <div class="shelf-header"><button id="shelfListButton" aria-pressed="true">搁置</button><button id="stashListButton" aria-pressed="false">Git Stash</button></div>
    <div id="stashList"></div>
  </main>
  <main id="console" class="console" hidden>
    <div class="console-header"><span>Git 命令与输出</span><button id="clearConsole">清空</button></div>
    <div id="consoleOutput" role="log" aria-label="Git 命令与输出"></div>
  </main>
  <dialog id="rewordDialog" aria-labelledby="rewordTitle">
    <form method="dialog">
      <label id="rewordTitle" for="rewordMessage"></label>
      <textarea id="rewordMessage" required rows="6"></textarea>
      <div class="detail-actions">
        <button type="submit" value="cancel" formnovalidate>取消</button>
        <button type="submit" value="save" class="primary">继续</button>
      </div>
    </form>
  </dialog>
  <div id="popup" class="popup" role="menu" hidden></div>
  <dialog id="workflow" aria-labelledby="workflowTitle"></dialog>
  <script nonce="${nonce}" src="${resource('graph.js')}"></script>
  <script nonce="${nonce}" src="${resource('references.js')}"></script>
  <script nonce="${nonce}" src="${resource('controls.js')}"></script>
  <script nonce="${nonce}" src="${resource('tools-ui.js')}"></script>
  <script nonce="${nonce}" src="${resource('workbench.js')}"></script>
  <script nonce="${nonce}" src="${resource('history-actions.js')}"></script>
  <script nonce="${nonce}" src="${resource('workflows.js')}"></script>
  ${mode === 'change' ? `<script nonce="${nonce}" src="${resource('change-diff.js')}"></script>` : ''}
</body>
</html>`;
}

module.exports = { activate };
