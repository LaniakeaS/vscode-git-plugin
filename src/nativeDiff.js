const vscode = require('vscode');
const path = require('node:path');
const { nativeBlocks } = require('./partial');

const scheme = 'git-workbench-change';
const toggleCommand = 'gitWorkbench.toggleBlock';

function revisionText(diff, right) {
  const omit = right ? '-' : '+';
  return diff.hunks[0].lines.filter(line => line.text[0] !== omit)
    .map(line => line.text.slice(1) + (line.noNewline ? '' : '\n')).join('');
}

function registerNativeDiff(context, shared) {
  const sessions = new Map();
  const lenses = new vscode.EventEmitter();
  const revisions = new vscode.EventEmitter();
  let timer;
  let focused;
  let notified = false;

  async function checkCodeLens(uri) {
    if (notified) return;
    const document = vscode.workspace.textDocuments.find(item => item.uri.toString() === uri.toString());
    const config = vscode.workspace.getConfiguration('diffEditor', document || uri);
    if (config.get('codeLens') !== false) return;
    notified = true;
    const setting = config.inspect('codeLens');
    // A same-version VSIX reinstall can restart the host while retaining the window's old defaults.
    const stale = setting?.defaultValue === false &&
      ![setting.globalValue, setting.workspaceValue, setting.workspaceFolderValue, setting.defaultLanguageValue,
        setting.globalLanguageValue, setting.workspaceLanguageValue, setting.workspaceFolderLanguageValue].includes(false);
    const action = stale ? '重新加载窗口' : '打开设置';
    const message = stale
      ? '当前窗口尚未加载 Git Workbench 的 CodeLens 默认值。请保存工作，重新加载窗口后从工作区改动重新打开文件。'
      : '差异编辑器的 CodeLens 已关闭。启用 diffEditor.codeLens 即可显示「暂存此块」。';
    if (await vscode.window.showInformationMessage(message, action) !== action) return;
    if (stale) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    else await vscode.commands.executeCommand('workbench.action.openSettings', '@id:diffEditor.codeLens');
  }

  function activeSession() {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && input.original.scheme === scheme) {
      return sessions.get(input.original.query);
    }
  }

  function refresh() {
    const session = activeSession();
    if (!session) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (session !== activeSession() || shared.operationRoots.has(session.root)) return;
      const previous = session.diff;
      const version = session.pendingVersion;
      try {
        const next = await session.reload(previous);
        if (activeSession() !== session || session.diff !== previous || version !== session.pendingVersion ||
            shared.operationRoots.has(session.root)) return;
        if (next === previous && !version) return;
        session.pendingVersion = undefined;
        if (next !== previous) {
          session.diff = next;
          revisions.fire(session.original);
          if (session.modified.scheme === scheme) revisions.fire(session.modified);
        }
        lenses.fire();
      } catch (error) {
        if (activeSession() === session) vscode.window.showErrorMessage(error.message);
      }
    }, 180);
  }

  function close(key) {
    sessions.get(key)?.listener?.dispose();
    sessions.delete(key);
  }

  function updateFocus() {
    const session = activeSession();
    if (focused === session) return;
    focused = session;
    lenses.fire();
    refresh();
  }

  context.subscriptions.push(
    lenses, revisions,
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      onDidChange: revisions.event,
      provideTextDocumentContent(uri) {
        const session = sessions.get(uri.query);
        if (session?.diff) return revisionText(session.diff, uri.fragment === 'right');
        return vscode.workspace.textDocuments.find(document => document.uri.toString() === session?.modified.toString())?.getText() || '';
      }
    }),
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme }], {
      onDidChangeCodeLenses: lenses.event,
      provideCodeLenses(document) {
        const session = activeSession();
        if (!session?.diff || session.pendingVersion || document.uri.toString() !== session.modified.toString() || document.isDirty) return [];
        const { diff } = session;
        return nativeBlocks(diff).map(({ line, checked, partial }, index) => {
          const position = Math.min(line, document.lineCount - 1);
          const title = checked ? '☑ 取消暂存此块' : partial ? '◩ 暂存此块剩余行' : '☐ 暂存此块';
          return new vscode.CodeLens(new vscode.Range(position, 0, position, 0), {
            title, command: toggleCommand, arguments: [diff.token, index, checked]
          });
        });
      }
    }),
    vscode.commands.registerCommand(toggleCommand, async (token, index, checked) => {
      const session = activeSession();
      const diff = session?.diff;
      if (!diff || session.pendingVersion || diff.token !== token || !diff.blocks[index]) return;
      try {
        await session.toggle(diff, diff.blocks[index], checked);
        lenses.fire();
      } catch (error) {
        refresh();
        vscode.window.showErrorMessage(error.stderr?.toString().trim() || error.message);
      }
    }),
    // Don't publish commands for the old snapshot while the saved file is being re-read.
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      const session = activeSession();
      if (document.uri.scheme !== 'file' || document.uri.toString() !== session?.modified.toString()) return;
      if (contentChanges.length) session.pendingVersion = document.version;
      if (session.pendingVersion && !document.isDirty) refresh();
    }),
    vscode.workspace.onDidSaveTextDocument(document => {
      const session = activeSession();
      if (document.uri.toString() !== session?.modified.toString()) return;
      session.pendingVersion = document.version;
      refresh();
    }),
    vscode.window.tabGroups.onDidChangeTabGroups(updateFocus),
    vscode.window.tabGroups.onDidChangeTabs(event => {
      for (const tab of event.closed) {
        const input = tab.input;
        if (!(input instanceof vscode.TabInputTextDiff) || input.original.scheme !== scheme) continue;
        const stillOpen = vscode.window.tabGroups.all.some(group => group.tabs.some(other =>
          other.input instanceof vscode.TabInputTextDiff && other.input.original.toString() === input.original.toString()));
        if (!stillOpen) close(input.original.query);
      }
      updateFocus();
    }),
    shared.surfaceEvents.event(event => {
      if (event.event === 'changed' && event.root === activeSession()?.root) refresh();
    }),
    { dispose() {
      clearTimeout(timer);
      for (const key of sessions.keys()) close(key);
    } }
  );

  return async ({ root, file, staged, diff, repo, reload, toggle }) => {
    const key = JSON.stringify([root, file.path, staged]);
    const original = vscode.Uri.from({ scheme, path: '/' + path.basename(file.path), query: key });
    const modified = diff.right === '暂存区' || diff.deleted
      ? original.with({ fragment: 'right' }) : vscode.Uri.file(path.join(root, file.path));
    close(key);
    sessions.set(key, { root, original, modified, diff, reload, toggle, listener: repo?.state.onDidChange(refresh) });
    revisions.fire(original);
    if (modified.scheme === scheme) revisions.fire(modified);
    try {
      await vscode.commands.executeCommand('vscode.diff', original, modified, file.path + ' · ' + diff.left + ' ↔ ' + diff.right);
      updateFocus();
      void checkCodeLens(modified);
    } catch (error) {
      close(key);
      throw error;
    }
  };
}

module.exports = { registerNativeDiff };
