/* 任务工作台的导航、检视器和命令面板。会话、工具和审批仍以服务端事件为准。 */
(function (root) {
  'use strict';

  function jsonObject(raw) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (_) { /* 历史上也存过纯文字工具结果。 */ }
    }
    return {};
  }

  function commandResult(result) {
    const data = jsonObject(result.data || result);
    const meta = jsonObject(result.metadata);
    const exit = meta.exit_code ?? data.exit_code;
    const duration = meta.duration_ms ?? data.duration_ms;
    return {
      exit: typeof exit === 'number' ? exit : null,
      duration: typeof duration === 'number' && duration >= 0 ? duration : null,
      output: typeof data.output === 'string' ? data.output : '',
      note: result.error || data.note || '',
      truncated: Boolean(result.truncated || meta.spilled)
    };
  }

  function diffRows(diff, limit = 2000) {
    const lines = String(diff || '').replace(/\r\n/g, '\n').split('\n');
    if (!lines[lines.length - 1]) lines.pop();
    let before = null;
    let after = null;
    const rows = lines.slice(0, limit).map(function (line) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
        return { kind: 'hunk', line, before: null, after: null };
      }
      if (before === null || line.startsWith('diff ') || line.startsWith('\\')) {
        return { kind: 'file', line, before: null, after: null };
      }
      if (line[0] === '+') return { kind: 'add', line, before: null, after: after++ };
      if (line[0] === '-') return { kind: 'del', line, before: before++, after: null };
      if (line[0] === ' ') return { kind: 'context', line, before: before++, after: after++ };
      return { kind: 'file', line, before: null, after: null };
    });
    return { rows, remaining: Math.max(0, lines.length - limit) };
  }

  function pathLabel(path, workspace) {
    const file = String(path || '').replaceAll('\\', '/');
    const base = String(workspace || '').replaceAll('\\', '/').replace(/\/$/, '');
    const insensitive = /^[a-z]:\//i.test(base) || base.startsWith('//');
    if (base && (insensitive ? file.toLowerCase().startsWith(base.toLowerCase() + '/') : file.startsWith(base + '/'))) {
      return file.slice(base.length + 1);
    }
    return file;
  }

  function changeIndex(checkpoints, tools, workspace) {
    const entries = new Map();
    const insensitive = /^[a-z]:[\\/]/i.test(workspace || '') || String(workspace || '').startsWith('\\\\');
    const keyFor = function (path) {
      const label = pathLabel(path, workspace).replace(/^\.\//, '');
      return insensitive ? label.toLowerCase() : label;
    };
    for (const checkpoint of checkpoints) {
      const paths = Array.isArray(checkpoint.paths) ? checkpoint.paths : [checkpoint.sample];
      for (const path of paths.filter(Boolean)) {
        const key = keyFor(path);
        const existing = entries.get(key);
        if (!existing || existing.step > checkpoint.step) entries.set(key, { key, path, step: checkpoint.step });
      }
    }
    for (const tool of tools) {
      if (!tool.path || tool.status !== 'success' || tool.historical) continue;
      const key = keyFor(tool.path);
      if (!entries.has(key)) entries.set(key, { key, path: tool.path, step: tool.step });
    }
    return Array.from(entries.values()).sort((a, b) => a.key.localeCompare(b.key));
  }

  function mount(actions) {
    const get = (id) => document.getElementById(id);
    const app = get('app');
    const main = get('main');
    const inspector = get('wb-inspector');
    const tabs = Array.from(get('wb-inspector-tabs').querySelectorAll('[data-wb-tab]'));
    const content = get('wb-inspector-content');
    const palette = get('wb-palette');
    const search = get('wb-command-query');
    const commandList = get('wb-command-results');
    const confirmDialog = get('wb-confirm');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const contentAnimations = new WeakMap();
    const state = {
      view: {}, approvals: new Map(), tools: new Map(),
      checkpoints: [], plan: [], context: null, tab: 'changes',
      change: null, command: '', restore: null, restoring: false
    };
    let renderedRecent = '';
    let renderedPending = '';
    let inspectorFrame = 0;
    let width = 420;
    let paletteIndex = 0;
    let paletteCommands = [];
    let slashPalette = false;
    let changeRequest = 0;

    function node(tag, className, text) {
      const item = document.createElement(tag);
      if (className) item.className = className;
      if (text !== undefined) item.textContent = text;
      return item;
    }

    function button(className, text, fn) {
      const item = node('button', className, text);
      item.type = 'button';
      item.addEventListener('click', fn);
      return item;
    }

    function revealContent(element) {
      if (reduceMotion.matches || typeof element.animate !== 'function') return;
      contentAnimations.get(element)?.cancel();
      contentAnimations.set(element, element.animate([
        { opacity: 0.55, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' }
      ], { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' }));
    }

    function projectLabel(session) {
      return session && session.title ? session.title : '未命名任务';
    }

    function renderRecent(view) {
      if (!view.empty) return;
      const items = (view.sessions || []).filter(s => s.id !== view.id && (s.workspace || '') === (view.root || '')).slice(0, 3);
      const signature = JSON.stringify(items.map(s => [s.id, s.title]));
      if (renderedRecent !== signature) {
        renderedRecent = signature;
        const rows = items.map(function (s) {
          const row = button('wb-recent-item', undefined, () => actions.loadSession(s.id));
          row.append(node('span', '', projectLabel(s)));
          return row;
        });
        get('wb-recent-list').replaceChildren(...rows);
      }
      get('wb-recent').hidden = !items.length;
    }

    function renderPending() {
      const pending = Array.from(state.approvals.values());
      const sessions = state.view.sessions || [];
      const labels = pending.map(function (req) {
        const s = sessions.find(s => s.id === req.session_id);
        return [projectLabel(s), req.approval_id, req.tool];
      });
      const signature = JSON.stringify(labels);
      if (renderedPending !== signature) {
        renderedPending = signature;
        const rows = pending.map(function (req, index) {
          const row = button('wb-pending-item', undefined, () => actions.goApproval(req));
          const label = labels[index][0];
          const description = actions.toolPhrase(req.tool) + (req.subagent_id ? ' · 子任务 ' + req.subagent_id : '');
          const name = node('span');
          name.append(node('strong', '', label), node('small', '', description));
          row.append(name);
          row.title = label + ' · ' + description;
          return row;
        });
        get('wb-pending-list').replaceChildren(...rows);
        get('wb-pending-count').textContent = pending.length;
        get('wb-pending').hidden = !pending.length;
      }
      const current = pending.filter(req => req.session_id === state.view.id);
      const shortcut = get('wb-approval-shortcut');
      shortcut.hidden = !pending.length;
      shortcut.textContent = '待审批' + (pending.length > 1 ? ' ' + pending.length : '');
      document.querySelectorAll('#session-list .session-item').forEach(function (row) {
        row.classList.toggle('awaiting', pending.some(req => req.session_id === row.dataset.id));
      });
      return current.length;
    }

    function updateView(view) {
      const previous = state.view;
      if (state.view.busy !== view.busy || state.view.changing !== view.changing || state.view.activeRoot !== view.activeRoot) refreshInspector();
      state.view = view;
      const empty = view.empty;
      main.classList.toggle('wb-empty-view', empty);
      get('wb-welcome').hidden = !empty;
      get('wb-empty-tools').hidden = !empty;
      get('wb-project').hidden = empty;
      get('wb-project').textContent = view.workspaceName || '工作台';
      get('wb-project').title = view.root || '';
      get('wb-title').textContent = empty ? view.workspaceName || '工作台' : view.title || '当前任务';
      get('wb-title').title = view.title || '';
      get('wb-new-task').disabled = !view.ready;
      get('wb-choose-workspace').hidden = !!view.root;
      get('wb-workspace').hidden = !view.root;
      get('wb-workspace-path').textContent = view.root || '';
      get('wb-workspace-path').title = view.root || '';
      const status = renderPending() ? '' : view.status;
      const statusLabel = { running: '运行中', sending: '正在提交', done: '已完成', cancelled: '已中断', error: '执行未完成' };
      const statusElement = get('wb-state');
      statusElement.hidden = !statusLabel[status];
      statusElement.dataset.status = status || '';
      statusElement.textContent = statusLabel[status] || '';
      renderRecent(view);
      if (!empty && (previous.empty || previous.id !== view.id)) revealContent(get('messages'));
    }

    function addApproval(req) {
      if (!req.approval_id) return;
      state.approvals.set(req.approval_id, req);
      updateView(state.view);
    }

    function resolveApproval(id) {
      if (state.approvals.delete(id)) updateView(state.view);
    }

    function resetApprovals() {
      state.approvals.clear();
      updateView(state.view);
    }

    function approvalsFor(id) {
      return Array.from(state.approvals.values()).filter(req => req.session_id === id);
    }

    function resizePanel(value) {
      const available = Math.floor(window.innerWidth - (app.classList.contains('wb-nav-collapsed') ? 0 : get('sidebar').offsetWidth) - 510);
      const maximum = Math.max(320, Math.min(640, available));
      width = Math.max(320, Math.min(maximum, Math.round(value)));
      inspector.style.setProperty('--wb-inspector-width', width + 'px');
      const handle = get('wb-inspector-resize');
      handle.setAttribute('aria-valuemax', maximum);
      handle.setAttribute('aria-valuenow', width);
    }

    function showInspector(tab) {
      if (tab) state.tab = tab;
      inspector.hidden = false;
      inspector.inert = false;
      get('wb-toggle-inspector').setAttribute('aria-expanded', 'true');
      if (window.innerWidth >= 1200) resizePanel(width);
      renderInspector();
    }

    function closeInspector() {
      if (inspector.hidden) return false;
      const returnFocus = inspector.contains(document.activeElement);
      const toggle = get('wb-toggle-inspector');
      toggle.setAttribute('aria-expanded', 'false');
      if (returnFocus) (toggle.offsetWidth ? toggle : get('input')).focus({ preventScroll: true });
      inspector.inert = true;
      inspector.hidden = true;
      return true;
    }

    function toggleInspector() {
      if (!closeInspector()) showInspector();
    }

    function toggleNav(collapse) {
      app.classList.toggle('wb-nav-collapsed', collapse);
      get('wb-show-nav').hidden = !collapse;
      if (!inspector.hidden && window.innerWidth >= 1200) resizePanel(width);
      get(collapse ? 'wb-show-nav' : 'wb-hide-nav').focus();
    }

    function setCheckpoints(steps) {
      state.checkpoints = steps || [];
      refreshInspector();
    }

    function setPlan(plan) {
      state.plan = plan || [];
      refreshInspector();
    }

    function setContext(context) {
      state.context = context;
      const shortcut = get('wb-context-shortcut');
      shortcut.hidden = !context;
      shortcut.querySelector('span').textContent = context ? Math.max(0, Number(context.percent) || 0).toFixed(0) + '%' : '';
      if (state.tab === 'context' && !inspector.hidden) refreshInspector();
    }

    function setTool(tool) {
      if (!tool.path && tool.kind !== 'terminal') return;
      state.tools.set(tool.key, tool);
      if (!inspector.hidden && (state.tab === 'changes' || state.tab === 'terminal')) refreshInspector();
    }

    function removeTool(key) {
      state.tools.delete(key);
      if (state.command === key) state.command = '';
      refreshInspector();
    }

    function resetTask() {
      state.checkpoints = [];
      state.plan = [];
      setContext(null);
      state.tools.clear();
      state.change = null;
      state.command = '';
      changeRequest++;
      refreshInspector();
    }

    function refreshInspector() {
      if (inspector.hidden || inspectorFrame) return;
      inspectorFrame = requestAnimationFrame(function () {
        inspectorFrame = 0;
        if (!inspector.hidden) renderInspector();
      });
    }

    function empty(target, message) { target.append(node('p', 'wb-inspector-empty', message)); }

    function section(title, parent) {
      const wrapper = node('section', 'wb-inspector-block');
      const heading = node('h3', 'wb-section-title', title);
      wrapper.append(heading);
      parent.append(wrapper);
      return wrapper;
    }

    function detail(title, hint, parent) {
      const card = node('section', 'wb-panel-card');
      const heading = node('header', 'wb-panel-card-head');
      heading.append(node('strong', '', title));
      if (hint) heading.append(node('small', '', hint));
      card.append(heading);
      parent.append(card);
      return card;
    }

    function entryRow(label, hint, active, action) {
      const item = button('wb-inspector-row', undefined, action);
      item.append(node('span', '', label));
      if (hint) item.append(node('small', '', hint));
      if (active) item.setAttribute('aria-current', 'true');
      return item;
    }

    function renderDiff(change, parent) {
      const title = pathLabel(change.path, state.view.root) || '文件改动';
      const hint = change.preview ? '执行前预览' : change.compare === 'current' ? '检查点与当前文件对比' : '';
      const card = detail(title, hint, parent);
      const body = card.firstElementChild;
      if (typeof change.added === 'number' && (change.added || change.removed)) {
        body.append(node('span', 'diffstat add', '+' + change.added), node('span', 'diffstat del', '−' + (change.removed || 0)));
      }
      if (change.loading || change.note || !change.diff) {
        const note = change.loading ? '正在读取文件改动…' : change.note || '没有可显示的差异。';
        card.append(node('p', 'wb-panel-note', note));
      }
      if (!change.diff) return;
      const scroller = node('div', 'wb-output wb-diff');
      scroller.tabIndex = 0;
      scroller.setAttribute('aria-label', '代码差异');
      const table = node('table');
      const tbody = node('tbody');
      const diff = diffRows(change.diff);
      for (const row of diff.rows) {
        const tr = node('tr', row.kind);
        tr.append(node('td', 'wb-line-no', row.before ?? ''), node('td', 'wb-line-no', row.after ?? ''), node('td', 'wb-diff-code', row.line));
        tbody.append(tr);
      }
      table.append(tbody);
      scroller.append(table);
      card.append(scroller);
      if (diff.remaining) card.append(node('p', 'wb-panel-note', '还有 ' + diff.remaining + ' 行未展开。'));
    }

    function renderChanges(parent, files) {
      if (files.length) {
        const list = node('div', 'wb-inspector-list');
        for (const file of files) {
          const name = pathLabel(file.path, state.view.root);
          const active = state.change && pathLabel(state.change.path, state.view.root) === name;
          list.append(entryRow(name, '›', active, () => openDiff(file)));
        }
        section('变更文件', parent).append(list);
      }
      if (state.change) renderDiff(state.change, parent);
      if (!files.length && !state.change) empty(parent, '任务执行产生文件变更后，会显示在这里。');
      if (!state.checkpoints.length) return;
      const list = node('div', 'wb-checkpoints');
      const enabled = !state.view.busy && !state.view.changing && !state.restoring && state.view.root === state.view.activeRoot;
      for (const checkpoint of state.checkpoints) {
        const line = node('div', 'wb-checkpoint');
        const label = node('span', '', '步骤 ' + checkpoint.step + ' · ' + checkpoint.files + ' 个文件');
        if (checkpoint.sample) label.title = pathLabel(checkpoint.sample, state.view.root);
        const restore = button('wb-button', '回到此处', () => confirmRewind(checkpoint.step));
        restore.disabled = !enabled;
        line.append(label, restore);
        list.append(line);
      }
      const all = button('wb-button wb-danger-button', '回滚本会话全部变更', () => confirmRewind(0));
      all.disabled = !enabled;
      list.append(all);
      section('检查点', parent).append(list);
    }

    function renderTerminal(parent) {
      const commands = Array.from(state.tools.values()).filter(tool => tool.kind === 'terminal').reverse();
      if (!commands.length) { empty(parent, '这项任务还没有命令输出。'); return; }
      const selected = commands.find(c => c.key === state.command) || commands[0];
      const list = node('div', 'wb-inspector-list');
      for (const command of commands) {
        const hint = command.exit === null || command.exit === undefined ? (command.status === 'running' ? '运行中' : '') : 'exit ' + command.exit;
        list.append(entryRow(command.command || command.label, hint, command === selected, () => openCommand(command.key)));
      }
      section('命令记录', parent).append(list);
      const hint = [selected.exit == null ? '' : 'exit ' + selected.exit, selected.duration == null ? '' : selected.duration + ' ms'].filter(Boolean).join(' · ');
      const card = detail(selected.command || selected.label, hint, parent);
      const pre = node('pre', 'wb-output', selected.output || (selected.status === 'running' ? '正在等待命令输出…' : '这条命令没有输出。'));
      pre.tabIndex = 0;
      pre.setAttribute('aria-label', '终端输出');
      card.append(pre);
      if (selected.note) card.append(node('p', 'wb-panel-note', selected.note));
      if (selected.truncated) card.append(node('p', 'wb-panel-note', '当前显示工具保存的输出片段。'));
    }

    function renderPlan(parent) {
      if (!state.plan.length) { empty(parent, '这项任务还没有创建计划。'); return; }
      const list = node('ul', 'wb-plan wb-panel-card');
      const icons = { pending: '○', in_progress: '◐', completed: '✓', cancelled: '×' };
      const labels = { pending: '待办', in_progress: '进行中', completed: '已完成', cancelled: '已取消' };
      for (const item of state.plan) {
        const row = node('li');
        const icon = node('span', item.status, icons[item.status] || icons.pending);
        icon.title = labels[item.status] || labels.pending;
        icon.setAttribute('aria-label', icon.title);
        row.append(icon, node('span', '', item.content));
        list.append(row);
      }
      parent.append(list);
    }

    function renderContext(parent) {
      const d = state.context;
      if (!d) { empty(parent, '发送任务后可查看模型与上下文用量。'); return; }
      const percent = Math.max(0, Number(d.percent) || 0);
      const block = node('section', 'wb-panel-card wb-context');
      const meter = node('div', 'wb-context-meter');
      meter.setAttribute('aria-hidden', 'true');
      const fill = node('i');
      fill.style.width = Math.min(100, percent) + '%';
      meter.append(fill);
      const fmt = actions.fmtTokens;
      block.append(node('h3', 'wb-section-title', '已用 ' + fmt(d.used) + ' / ' + fmt(d.budget) + ' tokens · ' + percent.toFixed(1) + '%'), meter);
      const hit = Number(d.cache_hit) || 0;
      const miss = Number(d.cache_miss) || 0;
      const rows = [
        ['生效模型', d.model || d.model_id || '—'], ['窗口上限', d.window ? fmt(d.window) + ' tokens' : '—'],
        ['消息条数', String(d.messages || 0)], ['累计用量', fmt(d.total_tokens) + ' tokens'],
        ['缓存命中率', hit + miss ? (hit / (hit + miss) * 100).toFixed(1) + '%' : '—']
      ];
      const metrics = node('dl', 'wb-context-metrics');
      for (const [key, value] of rows) {
        const row = node('div');
        row.append(node('dt', '', key), node('dd', '', value));
        metrics.append(row);
      }
      block.append(metrics);
      if (d.compressed) block.append(node('p', 'wb-panel-note', '已有 ' + (d.summarized || 0) + ' 条历史并入上下文摘要。'));
      if (d.over_budget && !d.compressed) block.append(node('p', 'wb-panel-note', '正在自动压缩上下文…'));
      else block.append(actions.ctxCompressBox());
      parent.append(block);
    }

    function renderInspector() {
      if (inspector.hidden) return;
      const files = changeIndex(state.checkpoints, state.tools.values(), state.view.root);
      const changes = get('wb-change-count');
      changes.textContent = files.length;
      changes.hidden = !files.length;
      const plans = get('wb-plan-count');
      plans.hidden = !state.plan.length;
      plans.textContent = state.plan.filter(t => t.status === 'completed').length + '/' + state.plan.length;
      for (const tab of tabs) {
        const active = tab.dataset.wbTab === state.tab;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active) content.setAttribute('aria-labelledby', tab.id);
      }
      const tabChanged = content.dataset.tab !== state.tab;
      const scroll = tabChanged ? 0 : content.scrollTop;
      content.dataset.tab = state.tab;
      const output = document.createDocumentFragment();
      if (state.tab === 'changes') renderChanges(output, files);
      else if (state.tab === 'terminal') renderTerminal(output);
      else if (state.tab === 'plan') renderPlan(output);
      else renderContext(output);
      // Context compression owns its button for the duration of the request.
      if (content.querySelector('.ctx-compress:disabled') && state.tab === 'context') return;
      content.replaceChildren(output);
      content.scrollTop = scroll;
      if (tabChanged) revealContent(content);
    }

    async function openDiff(file) {
      const request = ++changeRequest;
      const owner = state.view.id;
      const diff = file.diff || '';
      state.change = {
        path: file.path, diff, preview: Boolean(file.preview),
        loading: !diff && !file.preview && Boolean(file.path && owner),
        added: file.stats && file.stats.added, removed: file.stats && file.stats.removed, note: file.note
      };
      showInspector('changes');
      if (diff || file.preview || !file.path || !owner) return;
      const query = new URLSearchParams({ session_id: owner, path: file.path });
      if (Number.isInteger(file.step) && file.step > 0) query.set('step', file.step);
      const response = await actions.api('/api/diff?' + query);
      if (request !== changeRequest || owner !== state.view.id) return;
      state.change = response.ok ? { ...response.data, path: response.data.path || file.path } : { path: file.path, note: response.data.error || '无法读取文件改动。' };
      if (state.tab === 'changes') refreshInspector();
    }

    function openCommand(key) {
      state.command = key || '';
      showInspector('terminal');
    }

    function confirmRewind(step) {
      if (!state.view.id || state.view.busy || state.view.changing || state.restoring) return;
      state.restore = { id: state.view.id, step };
      get('wb-confirm-title').textContent = step ? '回滚到步骤 ' + step + ' 之前' : '回滚本会话全部变更';
      get('wb-confirm-copy').textContent = '这会将所选范围内的文件恢复到检查点，覆盖这些文件现在的内容。检查点之后新建的文件会被删除。任务记录会保留。';
      confirmDialog.returnValue = 'cancel';
      confirmDialog.showModal();
    }

    confirmDialog.addEventListener('close', async function () {
      const restore = state.restore;
      state.restore = null;
      if (!restore || confirmDialog.returnValue !== 'restore') return;
      if (state.view.id !== restore.id || state.view.busy || state.view.changing) return;
      state.restoring = true;
      refreshInspector();
      const result = await actions.rewind(restore.id, restore.step);
      state.restoring = false;
      if (result && state.view.id === restore.id) {
        state.change = null;
        changeRequest++;
        for (const [key, tool] of state.tools) {
          if (tool.path && (!restore.step || tool.step >= restore.step)) state.tools.delete(key);
        }
      }
      refreshInspector();
    });

    function commandOptions() {
      const commands = [
        { label: '新建任务', fn: actions.newTask },
        { label: '选择模型', fn: actions.selectModel },
        { label: '浏览项目文件', fn: actions.browseFiles },
        { label: '打开设置', fn: actions.settings },
        { label: '切换外观', fn: actions.theme },
        { label: '查看变更', key: 'Ctrl+\\', fn: () => showInspector('changes') },
        { label: '查看终端', fn: () => showInspector('terminal') },
        { label: '查看计划', fn: () => showInspector('plan') }
      ];
      for (const session of state.view.sessions || []) {
        commands.push({ label: '切换任务 · ' + projectLabel(session), terms: session.workspace, fn: () => actions.loadSession(session.id) });
      }
      return commands;
    }

    function highlightCommand(follow) {
      const options = commandList.querySelectorAll('button');
      options.forEach(function (b, i) { b.dataset.active = String(i === paletteIndex); });
      if (follow && options[paletteIndex]) options[paletteIndex].scrollIntoView({ block: 'nearest' });
    }

    function runCommand(item) {
      palette.close();
      if (slashPalette) actions.clearSlash();
      item.fn();
    }

    function drawCommands() {
      const query = search.value.trim().toLowerCase();
      paletteCommands = commandOptions().filter(item => (item.label + ' ' + (item.terms || '')).toLowerCase().includes(query)).slice(0, 40);
      paletteIndex = 0;
      const rows = paletteCommands.map(function (item, index) {
        const row = button('wb-command-result', undefined, () => runCommand(item));
        row.append(node('span', '', item.label));
        if (item.key) row.append(node('kbd', '', item.key));
        row.addEventListener('pointerenter', function () { paletteIndex = index; highlightCommand(false); });
        return row;
      });
      commandList.replaceChildren(...rows);
      if (!rows.length) empty(commandList, '没有匹配的命令或任务。');
      highlightCommand(false);
    }

    function openPalette(slash) {
      if (palette.open || confirmDialog.open) return;
      slashPalette = Boolean(slash);
      search.value = '';
      drawCommands();
      palette.showModal();
      search.focus();
    }

    search.addEventListener('input', drawCommands);
    search.addEventListener('keydown', function (event) {
      if (event.isComposing || !paletteCommands.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        paletteIndex = (paletteIndex + (event.key === 'ArrowDown' ? 1 : -1) + paletteCommands.length) % paletteCommands.length;
        highlightCommand(true);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        runCommand(paletteCommands[paletteIndex]);
      }
    });

    get('wb-command').addEventListener('click', () => openPalette(false));
    get('wb-command-close').addEventListener('click', () => palette.close());
    get('wb-theme').addEventListener('click', actions.theme);
    get('wb-new-task').addEventListener('click', actions.newTask);
    get('wb-choose-workspace').addEventListener('click', actions.chooseWorkspace);
    get('wb-toggle-inspector').addEventListener('click', toggleInspector);
    get('wb-close-inspector').addEventListener('click', closeInspector);
    get('wb-context-shortcut').addEventListener('click', function () { showInspector('context'); actions.requestContext(); });
    get('wb-approval-shortcut').addEventListener('click', function () {
      const request = approvalsFor(state.view.id)[0] || state.approvals.values().next().value;
      if (request) actions.goApproval(request);
    });
    get('wb-hide-nav').addEventListener('click', () => toggleNav(true));
    get('wb-show-nav').addEventListener('click', () => toggleNav(false));
    get('wb-empty-tools').querySelectorAll('[data-prompt]').forEach(function (suggestion) {
      suggestion.addEventListener('click', () => actions.fillPrompt(suggestion.dataset.prompt));
    });
    const handle = get('wb-inspector-resize');
    let resizing = null;
    handle.addEventListener('pointerdown', function (event) {
      if (event.button !== 0) return;
      resizing = { start: event.clientX, width };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', function (event) {
      if (resizing) resizePanel(resizing.width + resizing.start - event.clientX);
    });
    handle.addEventListener('lostpointercapture', function () { resizing = null; });
    handle.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      resizePanel(width + (event.key === 'ArrowLeft' ? 16 : -16));
    });
    window.addEventListener('resize', function () {
      if (!inspector.hidden && window.innerWidth >= 1200) resizePanel(width);
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(function () {
        if (!inspector.hidden && window.innerWidth >= 1200) resizePanel(width);
      }).observe(get('sidebar'));
    }
    tabs.forEach(function (tab, index) {
      function select(selected) {
        showInspector(selected.dataset.wbTab);
        if (selected.dataset.wbTab === 'context') actions.requestContext();
      }
      tab.addEventListener('click', () => select(tab));
      tab.addEventListener('keydown', function (event) {
        const to = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        select(tabs[to]);
        tabs[to].focus();
      });
    });

    return { updateView, addApproval, resolveApproval, resetApprovals, approvalsFor,
      setCheckpoints, setPlan, setContext, setTool, removeTool, resetTask, showInspector,
      closeInspector, toggleInspector, openDiff, openCommand, openPalette };
  }

  const exports = { mount, diffRows, jsonObject, commandResult, changeIndex, pathLabel };
  if (typeof module === 'object' && module.exports) module.exports = exports;
  else root.CodeForgeWorkbench = exports;
})(globalThis);
