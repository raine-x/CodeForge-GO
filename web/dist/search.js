// 全局搜索弹窗（新建任务上方入口 / Ctrl+K）。
(function (root) {
  'use strict';

  const SEARCH_FILTERS = [
    { key: 'all', label: '全部' },
    { key: 'session', label: '任务' },
    { key: 'message', label: '消息' },
    { key: 'project', label: '项目' },
    { key: 'memory', label: '记忆' },
    { key: 'skill', label: '技能' },
    { key: 'file', label: '文件' }
  ];
  const SEARCH_TYPE_LABELS = {
    project: '项目', session: '任务', message: '消息', memory: '记忆', skill: '技能', file: '文件'
  };

  function splitHighlightParts(text, query) {
    const raw = String(text || '');
    const q = String(query || '').trim();
    if (!raw || !q) return [{ text: raw, hit: false }];
    const terms = [q];
    q.split(/\s+/).forEach(function (t) {
      if (t && terms.indexOf(t) < 0) terms.push(t);
    });
    terms.sort(function (a, b) { return b.length - a.length; });
    const pat = terms.map(function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|');
    if (!pat) return [{ text: raw, hit: false }];
    const re = new RegExp('(' + pat + ')', 'gi');
    const out = [];
    let last = 0, m;
    while ((m = re.exec(raw)) !== null) {
      if (!m[0]) { re.lastIndex++; continue; }
      if (m.index > last) out.push({ text: raw.slice(last, m.index), hit: false });
      out.push({ text: m[0], hit: true });
      last = m.index + m[0].length;
    }
    if (last < raw.length) out.push({ text: raw.slice(last), hit: false });
    return out.length ? out : [{ text: raw, hit: false }];
  }

  function create(deps) {
    const {
      h, render, Fragment, api, CFGApp, hideWithAnim,
      getState, loadSession, openSettingsToPage, setWorkspace, addError, showBanner,
      insertIntoInput, insertPickedFile, renderSessions, focusInput,
      wsDisplayName, blankSession, messagesEl, syncToBottomBtn, setFollowTail, setPendingJump,
      setWsUnfolded
    } = deps;

    let searchOverlay = null;
    let searchReqSeq = 0;
    let searchTimer = null;
    let searchReturnFocus = null;
    const state = {
      query: '', type: 'all', includeArchived: true, currentProjectOnly: false,
      loading: false, error: '', results: [], counts: {}, total: 0, truncated: false, activeIdx: 0
    };

    function gsEl(id) { return searchOverlay ? searchOverlay.querySelector('#' + id) : null; }

    function HighlightText({ text, query }) {
      return splitHighlightParts(text, query).map((part, i) =>
        part.hit ? h('mark', { key: i }, part.text) : part.text);
    }

    function SearchTypeIcon({ type }) {
      const label = SEARCH_TYPE_LABELS[type] || type;
      let shapes;
      switch (type) {
        case 'session':
          shapes = [
            h('rect', { key: 'r', x: '4', y: '4', width: '16', height: '16', rx: '3' }),
            h('path', { key: 'p', d: 'M8 9.5h8M8 14.5h5' })
          ];
          break;
        case 'message':
          shapes = h('path', { d: 'M21 14a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z' });
          break;
        case 'project':
          shapes = h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' });
          break;
        case 'memory':
          shapes = h('path', { d: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.4 1 1.1 1 1.8V16h5v-.3c0-.7.4-1.4 1-1.8A6 6 0 0 0 12 3z' });
          break;
        case 'skill':
          shapes = h('path', { d: 'M13 2 4 14h7l-1 8 10-12h-7z' });
          break;
        default:
          shapes = [
            h('path', { key: 'a', d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }),
            h('path', { key: 'b', d: 'M14 3v5h5' })
          ];
          break;
      }
      return h('span', { class: 'wb-search-type-icon', 'data-type': type, title: label, 'aria-hidden': 'true' },
        h('svg', { viewBox: '0 0 24 24', focusable: 'false' }, shapes));
    }

    function searchRecentItems() {
      const { sessionsCache } = getState();
      return sessionsCache.filter(s => !blankSession(s)).slice(0, 6).map(s => ({
        type: 'session',
        id: s.id,
        session_id: s.id,
        title: s.title || '未命名任务',
        subtitle: wsDisplayName(s.workspace || '', s.workspace_name),
        workspace: s.workspace || '',
        message_count: s.message_count || 0,
        archived: !!s.archived_at
      }));
    }

    function visibleSearchItems() {
      return state.query.trim() ? state.results : searchRecentItems();
    }

    function scrollToSearchHit(seq, query) {
      let target = typeof seq === 'number' ? messagesEl.querySelector('[data-msg-seq="' + seq + '"]') : null;
      if (!target && query) {
        const needle = String(query).trim().toLowerCase();
        if (needle) {
          const rows = messagesEl.querySelectorAll('.msg-user, .msg-assistant');
          for (let i = 0; i < rows.length; i++) {
            if ((rows[i].textContent || '').toLowerCase().includes(needle)) {
              target = rows[i];
              break;
            }
          }
        }
      }
      if (!target) return;
      setFollowTail(false);
      syncToBottomBtn();
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      target.classList.remove('wb-search-flash');
      void target.offsetWidth;
      target.classList.add('wb-search-flash');
      setTimeout(function () { target.classList.remove('wb-search-flash'); }, 2200);
    }

    function activateSearchHit(item, secondaryAction) {
      if (!item) return;
      const { sessionID, wsReady, workspaceRoot, anyBusy, sessionsCache } = getState();
      const activeQuery = state.query.trim();
      closeGlobalSearch(false);
      switch (item.type) {
        case 'session':
          if (!item.session_id) return;
          if (item.session_id === sessionID) {
            focusInput();
          } else {
            if (!wsReady) { showBanner('正在连接服务，请稍后重试。', 'info'); return; }
            loadSession(item.session_id);
          }
          if (item.archived) showBanner('已打开归档任务，如需在侧栏保留可在 设置 → 归档 中恢复。', 'info');
          break;
        case 'message':
          if (!item.session_id) return;
          if (item.session_id === sessionID) {
            scrollToSearchHit(item.seq, activeQuery);
          } else {
            if (!wsReady) { showBanner('正在连接服务，请稍后重试。', 'info'); return; }
            setPendingJump({ sessionID: item.session_id, seq: item.seq, query: activeQuery });
            loadSession(item.session_id);
          }
          if (item.archived) showBanner('已打开归档任务，如需在侧栏保留可在 设置 → 归档 中恢复。', 'info');
          break;
        case 'project':
          if (item.workspace !== undefined) setWsUnfolded(item.workspace);
          if (item.session_id && !item.archived) {
            if (!wsReady) { showBanner('正在连接服务，请稍后重试。', 'info'); return; }
            loadSession(item.session_id);
          } else if (item.archived) {
            openSettingsToPage('archived');
          } else {
            renderSessions(sessionsCache);
          }
          break;
        case 'memory':
          if (!item.workspace || item.workspace === workspaceRoot) {
            openSettingsToPage('memory');
            return;
          }
          if (anyBusy()) {
            showBanner('记忆（' + (item.workspace_name || item.workspace) + '）：' + (item.snippet || item.title || ''), 'info');
            return;
          }
          setWorkspace(item.workspace, undefined, false).then(function (res) {
            if (res.ok) openSettingsToPage('memory');
            else addError(res.error || '无法切换到记忆所属工作区');
          });
          break;
        case 'skill':
          if (secondaryAction === 'settings' || item.enabled === false) {
            openSettingsToPage('skills');
          } else if (item.skill_name) {
            insertIntoInput('@' + item.skill_name);
          }
          break;
        case 'file':
          if (item.full_path || item.path) {
            insertPickedFile(item.full_path || item.path);
          }
          break;
      }
    }

    function renderSearchModal() {
      if (!searchOverlay) return;
      const { workspaceRoot } = getState();
      const q = state.query.trim();
      const inp = gsEl('gs-input');
      if (inp && inp.value !== state.query) inp.value = state.query;
      const clearBtn = gsEl('gs-clear');
      if (clearBtn) clearBtn.hidden = !state.query;

      const totalAll = SEARCH_FILTERS.slice(1).reduce((sum, f) => sum + (Number(state.counts[f.key]) || 0), 0);
      render(h(Fragment, null,
        h('div', { class: 'wb-search-tabs', role: 'group', 'aria-label': '搜索分类' },
          SEARCH_FILTERS.map(f => {
            const count = f.key === 'all' ? totalAll : state.counts[f.key];
            return h('button', {
              key: f.key, type: 'button',
              class: 'wb-search-tab' + (state.type === f.key ? ' active' : ''),
              'data-search-type': f.key,
              'aria-pressed': String(state.type === f.key),
              onClick: () => {
                if (state.type === f.key) return;
                state.type = f.key;
                state.activeIdx = 0;
                if (state.query.trim()) executeGlobalSearch();
                else renderSearchModal();
              }
            }, f.label, q && count != null && h('small', null, count));
          })),
        h('div', { class: 'wb-search-toggles', role: 'group', 'aria-label': '筛选条件' },
          workspaceRoot && h('label', {
            class: 'wb-search-check' + (state.currentProjectOnly ? ' checked' : '')
          },
            h('input', {
              type: 'checkbox',
              class: 'wb-search-checkbox',
              checked: state.currentProjectOnly,
              onChange: (e) => {
                state.currentProjectOnly = !!e.currentTarget.checked;
                state.counts = {};
                if (state.query.trim()) executeGlobalSearch();
                else renderSearchModal();
              }
            }),
            h('span', null, '仅当前项目')),
          h('label', {
            class: 'wb-search-check' + (state.includeArchived ? ' checked' : '')
          },
            h('input', {
              type: 'checkbox',
              class: 'wb-search-checkbox',
              checked: state.includeArchived,
              onChange: (e) => {
                state.includeArchived = !!e.currentTarget.checked;
                state.counts = {};
                if (state.query.trim()) executeGlobalSearch();
                else renderSearchModal();
              }
            }),
            h('span', null, '含已归档')))), gsEl('gs-filters'));

      const items = visibleSearchItems();
      if (state.activeIdx >= items.length) state.activeIdx = Math.max(0, items.length - 1);
      const listEl = gsEl('gs-results');
      const countEl = gsEl('gs-count');
      if (inp) {
        if (items.length) inp.setAttribute('aria-activedescendant', 'gs-opt-' + state.activeIdx);
        else inp.removeAttribute('aria-activedescendant');
      }

      if (!q) {
        render(items.length ? h(Fragment, null,
          h('div', { class: 'wb-search-group-label' }, '最近任务'),
          items.map((item, idx) => h('div', { key: item.id, class: 'wb-search-row-wrap' },
            h('button', {
              id: 'gs-opt-' + idx, type: 'button', role: 'option',
              class: 'wb-search-row' + (idx === state.activeIdx ? ' sel' : ''),
              'aria-selected': String(idx === state.activeIdx),
              onClick: () => activateSearchHit(item)
            },
              h(SearchTypeIcon, { type: 'session' }),
              h('div', { class: 'wb-search-row-main' },
                h('div', { class: 'wb-search-row-head' },
                  h('span', { class: 'wb-search-row-title' }, item.title),
                  item.subtitle && h('span', { class: 'wb-search-row-sub' }, item.subtitle))))))) :
          h('div', { class: 'wb-search-empty' }, '暂无最近任务，输入关键字开始搜索'), listEl);
        if (countEl) countEl.textContent = items.length ? '最近 ' + items.length + ' 个任务' : '';
        return;
      }

      if (state.loading && !items.length) {
        render(h('div', { class: 'wb-search-empty' }, '正在搜索…'), listEl);
        if (countEl) countEl.textContent = '搜索中…';
        return;
      }
      if (state.error) {
        render(h('div', { class: 'wb-search-empty err' }, state.error), listEl);
        if (countEl) countEl.textContent = '';
        return;
      }
      if (!items.length) {
        render(h('div', { class: 'wb-search-empty' }, '未找到与「' + q + '」匹配的内容'), listEl);
        if (countEl) countEl.textContent = '0 条结果';
        return;
      }

      render(items.map((item, idx) => {
        const showSnippet = item.snippet && item.snippet !== item.title;
        return h('div', { key: item.type + ':' + item.id, class: 'wb-search-row-wrap' },
          h('button', {
            id: 'gs-opt-' + idx, type: 'button', role: 'option',
            class: 'wb-search-row' + (idx === state.activeIdx ? ' sel' : ''),
            'aria-selected': String(idx === state.activeIdx),
            onClick: () => activateSearchHit(item)
          },
            h(SearchTypeIcon, { type: item.type }),
            h('div', { class: 'wb-search-row-main' },
              h('div', { class: 'wb-search-row-head' },
                h('span', { class: 'wb-search-row-title' }, h(HighlightText, { text: item.title, query: q })),
                item.archived && h('span', { class: 'wb-search-arch' }, '已归档'),
                item.type === 'skill' && item.enabled === false && h('span', { class: 'wb-search-arch' }, '已停用'),
                item.subtitle && h('span', { class: 'wb-search-row-sub', title: item.subtitle },
                  h(HighlightText, { text: item.subtitle, query: q }))),
              showSnippet && h('div', { class: 'wb-search-snippet' },
                h(HighlightText, { text: item.snippet, query: q })))),
          item.type === 'skill' && h('button', {
            type: 'button',
            class: 'wb-search-row-action',
            'aria-label': '管理技能 ' + item.title,
            onClick: () => activateSearchHit(item, 'settings')
          }, '管理'));
      }), listEl);

      if (countEl) {
        countEl.textContent = state.truncated
          ? '显示 ' + items.length + ' / 共 ' + state.total + ' 条'
          : '共 ' + items.length + ' 条结果';
      }
    }

    async function executeGlobalSearch() {
      const q = state.query.trim();
      if (!q) {
        searchReqSeq++;
        state.loading = false;
        state.error = '';
        state.results = [];
        state.counts = {};
        state.total = 0;
        state.truncated = false;
        state.activeIdx = 0;
        renderSearchModal();
        return;
      }
      const reqId = ++searchReqSeq;
      state.loading = true;
      state.error = '';
      renderSearchModal();

      const { workspaceRoot } = getState();
      const params = new URLSearchParams({
        q,
        archived: state.includeArchived ? 'all' : '0',
        limit: '40'
      });
      if (state.type !== 'all') params.set('types', state.type);
      if (state.currentProjectOnly && workspaceRoot) params.set('workspace', workspaceRoot);

      const res = await api('/api/search?' + params.toString());
      if (reqId !== searchReqSeq) return;
      state.loading = false;
      if (!res.ok || !res.data || res.data.ok === false) {
        state.error = (res.data && res.data.error) || '搜索失败，请稍后重试';
        state.results = [];
        state.total = 0;
        state.truncated = false;
        renderSearchModal();
        return;
      }
      state.results = Array.isArray(res.data.results) ? res.data.results : [];
      const incomingCounts = res.data.counts || {};
      if (state.type === 'all') state.counts = incomingCounts;
      else state.counts = Object.assign({}, state.counts, incomingCounts);
      state.total = Number(res.data.total) || state.results.length;
      state.truncated = !!res.data.truncated;
      state.activeIdx = 0;
      renderSearchModal();
    }

    function trapSearchFocus(e) {
      if (e.key !== 'Tab' || !searchOverlay) return;
      const focusables = Array.from(searchOverlay.querySelectorAll('input:not([disabled]), button:not([disabled])'))
        .filter(el => !el.hidden && (el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const idx = focusables.indexOf(document.activeElement);
      if (e.shiftKey) {
        if (idx <= 0) { e.preventDefault(); last.focus(); }
      } else if (idx === -1 || idx >= focusables.length - 1) {
        e.preventDefault();
        first.focus();
      }
    }

    function buildSearchDialog() {
      searchOverlay = document.createElement('div');
      searchOverlay.id = 'search-overlay';
      searchOverlay.className = 'overlay hidden';
      CFGApp.mountDialog(searchOverlay, 'search');
      document.body.appendChild(searchOverlay);

      const inp = gsEl('gs-input');
      inp.setAttribute('aria-controls', 'gs-results');
      inp.addEventListener('input', function () {
        state.query = inp.value;
        state.counts = {};
        state.activeIdx = 0;
        clearTimeout(searchTimer);
        if (!state.query.trim()) {
          executeGlobalSearch();
          return;
        }
        renderSearchModal();
        searchTimer = setTimeout(executeGlobalSearch, 160);
      });
      inp.addEventListener('keydown', function (e) {
        if (e.isComposing) return;
        const items = visibleSearchItems();
        if (e.key === 'ArrowDown') {
          if (!items.length) return;
          e.preventDefault();
          state.activeIdx = (state.activeIdx + 1) % items.length;
          renderSearchModal();
          gsEl('gs-results').querySelector('.wb-search-row.sel')?.scrollIntoView?.({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
          if (!items.length) return;
          e.preventDefault();
          state.activeIdx = (state.activeIdx - 1 + items.length) % items.length;
          renderSearchModal();
          gsEl('gs-results').querySelector('.wb-search-row.sel')?.scrollIntoView?.({ block: 'nearest' });
        } else if (e.key === 'Enter') {
          if (!items.length) return;
          e.preventDefault();
          activateSearchHit(items[state.activeIdx] || items[0]);
        }
      });
      gsEl('gs-clear').addEventListener('click', function () {
        state.query = '';
        state.counts = {};
        clearTimeout(searchTimer);
        executeGlobalSearch();
        inp.focus();
      });
      gsEl('gs-close').addEventListener('click', () => closeGlobalSearch());
      searchOverlay.addEventListener('mousedown', function (e) {
        if (e.target === searchOverlay) closeGlobalSearch();
      });
      searchOverlay.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeGlobalSearch();
          return;
        }
        trapSearchFocus(e);
      });
    }

    function openGlobalSearch() {
      if (!searchOverlay) buildSearchDialog();
      const { workspaceRoot } = getState();
      searchReturnFocus = document.activeElement;
      if (state.currentProjectOnly && !workspaceRoot) state.currentProjectOnly = false;
      state.error = '';
      state.activeIdx = 0;
      searchOverlay.classList.remove('leaving', 'hidden');
      if (state.query.trim()) executeGlobalSearch();
      else renderSearchModal();
      const inp = gsEl('gs-input');
      inp?.focus();
      inp?.select?.();
    }

    function closeGlobalSearch(restoreFocus = true) {
      clearTimeout(searchTimer);
      searchReqSeq++;
      if (!searchOverlay || searchOverlay.classList.contains('hidden') || searchOverlay.classList.contains('leaving')) return false;
      hideWithAnim(searchOverlay);
      if (restoreFocus) {
        if (searchReturnFocus && searchReturnFocus.isConnected && typeof searchReturnFocus.focus === 'function') {
          searchReturnFocus.focus({ preventScroll: true });
        } else {
          focusInput();
        }
      }
      return true;
    }

    return {
      state,
      isOpen: () => !!(searchOverlay && !searchOverlay.classList.contains('hidden') && !searchOverlay.classList.contains('leaving')),
      open: openGlobalSearch,
      close: closeGlobalSearch,
      execute: executeGlobalSearch,
      render: renderSearchModal,
      scrollToHit: scrollToSearchHit
    };
  }

  root.CFGSearch = { create, splitHighlightParts };
})(globalThis);
