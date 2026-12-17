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
    const tabList = get('wb-inspector-tabs');
    const tabs = Array.from(tabList.querySelectorAll('[data-wb-tab]'));
    const content = get('wb-inspector-content');
    const confirmDialog = get('wb-confirm');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const contentAnimations = new WeakMap();
    const state = {
      view: {}, approvals: new Map(), tools: new Map(),
      checkpoints: [], plan: [], context: null, tab: 'changes',
      change: null, command: '', restore: null, restoring: false
    };
    const { h, render, Fragment } = root.preact;
    const MIN_INSPECTOR_WIDTH = 280;
    const MAX_INSPECTOR_WIDTH = 640;
    let inspectorFrame = 0;
    let width = MIN_INSPECTOR_WIDTH;
    let changeRequest = 0;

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

    function Recent({ items }) {
      return items.map(s => h('button', { key: s.id, type: 'button', class: 'wb-recent-item',
        onClick: () => actions.loadSession(s.id) }, h('span', null, projectLabel(s))));
    }

    function renderRecent(view) {
      if (!view.empty) return;
      const items = (view.sessions || []).filter(s => s.id !== view.id &&
        (s.workspace || '') === (view.root || '')).slice(0, 3);
      render(h(Recent, { items }), get('wb-recent-list'));
      get('wb-recent').hidden = !items.length;
    }

    function Approval({ req, title }) {
      const description = actions.toolPhrase(req.tool) + (req.subagent_id ? ' · 子任务 ' + req.subagent_id : '');
      return h('button', { type: 'button', class: 'wb-pending-item', title: title + ' · ' + description,
        onClick: () => actions.goApproval(req) },
        h('span', null, h('strong', null, title), h('small', null, description)));
    }

    function renderPending() {
      const pending = Array.from(state.approvals.values());
      const sessions = state.view.sessions || [];
      render(pending.map(req => h(Approval, { key: req.approval_id, req,
        title: projectLabel(sessions.find(s => s.id === req.session_id)) })), get('wb-pending-list'));
      get('wb-pending-count').textContent = pending.length;
      get('wb-pending').hidden = !pending.length;
      const current = pending.filter(req => req.session_id === state.view.id);
      const shortcut = get('wb-approval-shortcut');
      shortcut.hidden = !pending.length;
      shortcut.textContent = '待审批' + (pending.length > 1 ? ' ' + pending.length : '');
      return current.length;
    }

    function updateView(view) {
      const previous = state.view;
      if (state.view.busy !== view.busy || state.view.changing !== view.changing || state.view.activeRoot !== view.activeRoot) refreshInspector();
      state.view = view;
      const empty = view.empty;
      const welcome = get('wb-welcome');
      // Pin the outgoing illustration before the conversation changes the flex layout.
      if (!empty && !welcome.hidden && !reduceMotion.matches) {
        welcome.style.setProperty('--welcome-top', welcome.offsetTop + 'px');
      }
      main.classList.toggle('wb-empty-view', empty);
      welcome.hidden = !empty;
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
      const statusLabel = { running: '运行中', sending: '正在提交', cancelled: '已中断', error: '执行未完成' };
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
      actions.onApprovalsChange?.();
      updateView(state.view);
    }

    function resolveApproval(id) {
      if (state.approvals.delete(id)) {
        actions.onApprovalsChange?.();
        updateView(state.view);
      }
    }

    function resetApprovals() {
      if (!state.approvals.size) return;
      state.approvals.clear();
      actions.onApprovalsChange?.();
      updateView(state.view);
    }

    function approvalsFor(id) {
      return Array.from(state.approvals.values()).filter(req => req.session_id === id);
    }

    function resizePanel(value) {
      const available = Math.floor(window.innerWidth - (app.classList.contains('wb-nav-collapsed') ? 0 : get('sidebar').offsetWidth) - 510);
      const maximum = Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, available));
      width = Math.max(MIN_INSPECTOR_WIDTH, Math.min(maximum, Math.round(value)));
      inspector.style.setProperty('--wb-inspector-width', width + 'px');
      const handle = get('wb-inspector-resize');
      handle.setAttribute('aria-valuemin', MIN_INSPECTOR_WIDTH);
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

    const compact = window.matchMedia('(max-width: 820px)');
    let wideCollapsed = false;
    function toggleNav(collapse, focus = true) {
      if (!compact.matches) wideCollapsed = collapse;
      const sidebar = get('sidebar');
      // Keep the user's dragged width intact while the rail slides out.
      if (collapse) sidebar.style.setProperty('--rail-offset', -sidebar.offsetWidth + 'px');
      app.classList.toggle('wb-nav-collapsed', collapse);
      get('wb-show-nav').hidden = !collapse;
      if (!inspector.hidden && window.innerWidth >= 1200) resizePanel(width);
      if (focus) get(collapse ? 'wb-show-nav' : 'wb-hide-nav').focus({ preventScroll: true });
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
      if (state.tab === 'context' && !inspector.hidden) refreshInspector();
    }

    function refreshContext() {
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

    const empty = message => h('p', { class: 'wb-inspector-empty' }, message);
    const note = text => h('p', { class: 'wb-panel-note' }, text);
    function Section({ title, children }) {
      return h('section', { class: 'wb-inspector-block' }, h('h3', { class: 'wb-section-title' }, title), children);
    }
    function Card({ title, hint, stats, children }) {
      return h('section', { class: 'wb-panel-card' },
        h('header', { class: 'wb-panel-card-head' }, h('strong', null, title), hint && h('small', null, hint), stats),
        children);
    }
    function Entry({ label, hint, active, onClick }) {
      return h('button', { type: 'button', class: 'wb-inspector-row', 'aria-current': active ? 'true' : null, onClick },
        h('span', null, label), hint && h('small', null, hint));
    }

    function renderDiff(props) {
      const change = props.change;
      const title = pathLabel(change.path, state.view.root) || '文件改动';
      const hint = change.preview ? '执行前预览' : change.compare === 'current' ? '检查点与当前文件对比' : '';
      const stats = typeof change.added === 'number' && (change.added || change.removed)
        ? [h('span', { class: 'diffstat add' }, '+' + change.added),
           h('span', { class: 'diffstat del' }, '−' + (change.removed || 0))] : null;
      const diff = change.diff && diffRows(change.diff);
      const message = change.loading ? '正在读取文件改动…' : change.note || (!diff && '没有可显示的差异。');
      return h(Card, { title, hint, stats }, message && note(message),
        diff && h('div', { class: 'wb-output wb-diff', tabIndex: 0, 'aria-label': '代码差异' },
          h('table', null, h('tbody', null, diff.rows.map(row => h('tr', { class: row.kind },
            h('td', { class: 'wb-line-no' }, row.before ?? ''), h('td', { class: 'wb-line-no' }, row.after ?? ''),
            h('td', { class: 'wb-diff-code' }, row.line)))))),
        diff && diff.remaining > 0 && note('还有 ' + diff.remaining + ' 行未展开。'));
    }

    function Changes({ files }) {
      const { view, change, checkpoints } = state;
      const disabled = view.busy || view.changing || state.restoring || view.root !== view.activeRoot;
      const restore = (step, label, danger = '') => h('button', { type: 'button', class: 'wb-button' + danger,
        disabled, onClick: () => confirmRewind(step) }, label);
      return h(Fragment, null,
        files.length > 0 && h(Section, { title: '变更文件' },
          h('div', { class: 'wb-inspector-list' }, files.map(file => {
            const label = pathLabel(file.path, view.root);
            return h(Entry, { key: file.key, label, hint: '›',
              active: change && pathLabel(change.path, view.root) === label, onClick: () => openDiff(file) });
          }))),
        change && h(renderDiff, { key: change.path, change }),
        !files.length && !change && empty('任务执行产生文件变更后，会显示在这里。'),
        checkpoints.length > 0 && h(Section, { title: '检查点' },
          h('div', { class: 'wb-checkpoints' }, checkpoints.map(cp =>
            h('div', { key: cp.step, class: 'wb-checkpoint' },
              h('span', { title: cp.sample && pathLabel(cp.sample, view.root) }, '步骤 ' + cp.step + ' · ' + cp.files + ' 个文件'),
              restore(cp.step, '回到此处'))), restore(0, '回滚本会话全部变更', ' wb-danger-button'))));
    }

    function Terminal() {
      const commands = Array.from(state.tools.values()).filter(tool => tool.kind === 'terminal').reverse();
      if (!commands.length) return empty('这项任务还没有命令输出。');
      const selected = commands.find(c => c.key === state.command) || commands[0];
      const hint = [selected.exit == null ? '' : 'exit ' + selected.exit,
        selected.duration == null ? '' : selected.duration + ' ms'].filter(Boolean).join(' · ');
      return h(Fragment, null,
        h(Section, { title: '命令记录' }, h('div', { class: 'wb-inspector-list' },
          commands.map(c => h(Entry, { key: c.key, label: c.command || c.label, active: c === selected,
            hint: c.exit == null ? (c.status === 'running' ? '运行中' : '') : 'exit ' + c.exit,
            onClick: () => openCommand(c.key) })))),
        h(Card, { key: selected.key, title: selected.command || selected.label, hint },
          h('pre', { class: 'wb-output', tabIndex: 0, 'aria-label': '终端输出' },
            selected.output || (selected.status === 'running' ? '正在等待命令输出…' : '这条命令没有输出。')),
          selected.note && note(selected.note), selected.truncated && note('当前显示工具保存的输出片段。')));
    }

    function Plan() {
      if (!state.plan.length) return empty('这项任务还没有创建计划。');
      const statuses = { pending: ['○', '待办'], in_progress: ['◐', '进行中'], completed: ['✓', '已完成'], cancelled: ['×', '已取消'] };
      return h('ul', { class: 'wb-plan wb-panel-card' }, state.plan.map((item, i) => {
        const [icon, title] = statuses[item.status] || statuses.pending;
        return h('li', { key: item.id ?? i }, h('span', { class: item.status, title, 'aria-label': title }, icon),
          h('span', null, item.content));
      }));
    }

    function Compression() {
      return h('div', { class: 'wb-compression' }, actions.ctxCompressBox());
    }

    function Context() {
      const d = state.context;
      if (!d) return empty('发送任务后可查看模型与上下文用量。');
      const percent = Math.max(0, Number(d.percent) || 0);
      const fmt = actions.fmtTokens;
      const hit = Number(d.cache_hit) || 0;
      const miss = Number(d.cache_miss) || 0;
      const rows = [
        ['生效模型', d.model || d.model_id || '—'],
        ['上下文窗口', d.window ? fmt(d.window) + ' tokens' : '—'],
        ['压缩预算', d.budget ? fmt(d.budget) + ' tokens' : '—'],
        ['消息条数', String(d.messages || 0)], ['累计用量', fmt(d.total_tokens) + ' tokens'],
        ['缓存命中率', hit + miss ? (hit / (hit + miss) * 100).toFixed(1) + '%' : '—']
      ];
      return h('section', { class: 'wb-panel-card wb-context' },
        h('h3', { class: 'wb-section-title' }, '已用 ' + fmt(d.used) + ' tokens · 占压缩预算 ' + percent.toFixed(1) + '%'),
        h('div', { class: 'wb-context-meter', 'aria-hidden': 'true' },
          h('i', { style: { width: Math.min(100, percent) + '%' } })),
        h('dl', { class: 'wb-context-metrics' }, rows.map(([key, value]) =>
          h('div', { key }, h('dt', null, key), h('dd', null, value)))),
        d.compressed && note('已有 ' + (d.summarized || 0) + ' 条历史并入上下文摘要。'),
        d.over_budget && !d.compressed ? note('正在自动压缩上下文…') : h(Compression, { key: state.view.id }));
    }

    const panels = { changes: Changes, terminal: Terminal, plan: Plan, context: Context };

    function renderInspector() {
      if (inspector.hidden) return;
      const files = changeIndex(state.checkpoints, state.tools.values(), state.view.root);
      const changes = get('wb-change-count');
      changes.textContent = files.length;
      changes.hidden = !files.length;
      const plans = get('wb-plan-count');
      plans.hidden = !state.plan.length;
      plans.textContent = state.plan.filter(t => t.status === 'completed').length + '/' + state.plan.length;
      const tabChanged = content.dataset.tab !== state.tab;
      const scroll = tabChanged ? 0 : content.scrollTop;
      for (const tab of tabs) {
        const active = tab.dataset.wbTab === state.tab;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active) content.setAttribute('aria-labelledby', tab.id);
      }
      if (tabChanged || !tabList.style.getPropertyValue('--tab-offset')) {
        const index = tabs.findIndex(tab => tab.dataset.wbTab === state.tab);
        tabList.style.setProperty('--tab-offset', Math.max(0, index) * 100 + '%');
      }
      content.dataset.tab = state.tab;
      render(h(panels[state.tab] || Context, { files, key: state.view.id }), content);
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

    get('wb-global-search')?.addEventListener('click', () => actions.globalSearch?.());
    get('wb-new-task').addEventListener('click', actions.newTask);
    get('wb-choose-workspace').addEventListener('click', actions.chooseWorkspace);
    get('wb-toggle-inspector').addEventListener('click', toggleInspector);
    get('wb-close-inspector').addEventListener('click', closeInspector);
    get('wb-approval-shortcut').addEventListener('click', function () {
      const request = approvalsFor(state.view.id)[0] || state.approvals.values().next().value;
      if (request) actions.goApproval(request);
    });
    // A narrow desktop pane must leave the editor usable even at first launch.
    if (compact.matches) toggleNav(true, false);
    compact.addEventListener('change', () => toggleNav(compact.matches || wideCollapsed, false));
    main.addEventListener('pointerdown', () => {
      if (compact.matches && !app.classList.contains('wb-nav-collapsed')) toggleNav(true, false);
    });
    get('sidebar').addEventListener('keydown', event => {
      if (compact.matches && event.key === 'Escape' && !event.defaultPrevented &&
          !event.target.closest('input, textarea, [contenteditable]')) toggleNav(true);
    });
    get('sidebar').addEventListener('click', event => {
      if (compact.matches && event.target.closest('.session-item, .wb-pinned-item, #wb-new-task, #wb-global-search') &&
          !event.target.closest('.dots-btn, .pin-btn, input')) toggleNav(true, false);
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
      setCheckpoints, setPlan, setContext, refreshContext, setTool, removeTool, resetTask, showInspector,
      closeInspector, toggleInspector, openDiff, openCommand };
  }

  const exports = { mount, diffRows, jsonObject, commandResult, changeIndex, pathLabel };
  if (typeof module === 'object' && module.exports) module.exports = exports;
  else root.CodeForgeWorkbench = exports;
})(globalThis);
