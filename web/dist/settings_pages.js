// 设置页业务模块：常规诊断/用量、记忆、技能、MCP、内置插件、子智能体、归档管理。
(function (root) {
  'use strict';

  function create(deps) {
    const {
      $, h, render, Fragment, api, download, CFGSettings,
      settingsOverlay, showBanner, addInfo, addError,
      fmtTokens, wsDisplayName, showInlineMenu, SidebarButton,
      getSessionID, getModelChoices, fetchModelChoices,
      refreshThinkingSpec, renderModelBtn, renderModelPop,
      loadSessionList, applyDefaultThinkingSpec, setMcpFormSync
    } = deps;

    // ---------- 通知 / 步数 / 重试 / 思考档位 ----------
    function refreshNotifySwitch() {
      var el = document.getElementById('settings-notify');
      if (!el) return;
      api('/api/notify').then(function (res) {
        if (res.ok) el.checked = res.data.enabled !== false;
      });
    }

    function bindNotifySwitch() {
      var el = document.getElementById('settings-notify');
      if (!el) return;
      el.addEventListener('change', function () {
        var want = el.checked;
        el.disabled = true;
        api('/api/notify', { method: 'POST', body: { enabled: want } }).then(function (res) {
          if (!res.ok) {
            el.checked = !want;
            addError('通知设置保存失败：' + (res.data?.error || '未知错误'));
          }
          el.disabled = false;
        });
      });
    }

    function refreshThinkingLevelsForm(buildThinkingLevelsPicker) {
      const bar = document.getElementById('thinking-levels-bar');
      const result = document.getElementById('thinking-levels-result');
      if (!bar) return;
      api('/api/config').then(function (r) {
        if (!r.ok) return;
        const cfg = r.data || {};
        const cur = Array.isArray(cfg.thinking_levels) ? cfg.thinking_levels : ['disable', 'low', 'medium', 'high', 'xhigh', 'max'];
        bar.innerHTML = '';
        const picker = buildThinkingLevelsPicker(cur, {
          onChange: function (nextLevels) {
            if (result) { result.textContent = '保存中…'; result.style.color = ''; }
            api('/api/config', { method: 'POST', body: { thinking_levels: nextLevels } }).then(function (res) {
              const d = res.data || {};
              if (res.ok && d.ok) {
                if (result) { result.textContent = '已保存（拉条已更新）'; result.style.color = 'var(--accent, #4c9aff)'; }
                if (d.config && d.config.thinking) applyDefaultThinkingSpec(d.config.thinking);
                fetchModelChoices().then(function () {
                  refreshThinkingSpec();
                  renderModelBtn();
                  renderModelPop();
                });
              } else {
                if (result) { result.textContent = d.error || '保存失败'; result.style.color = ''; }
                showBanner('保存思考强度档位失败：' + (d.error || '未知错误'), 'error');
              }
            });
          }
        });
        bar.appendChild(picker.node);
      });
    }

    function refreshMaxStepsForm() {
      api('/api/config').then(function (res) {
        if (!res.ok) return;
        var el = document.getElementById('max-steps');
        if (el) el.value = res.data.max_steps > 0 ? res.data.max_steps : 500;
      });
    }

    function bindMaxStepsForm() {
      var btn = document.getElementById('max-steps-save');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var v = Math.max(1, Number(document.getElementById('max-steps').value) || 500);
        var result = document.getElementById('max-steps-result');
        btn.disabled = true;
        if (result) { result.textContent = '保存中…'; result.style.color = ''; }
        api('/api/config', { method: 'POST', body: { max_steps: v } }).then(function (res) {
          if (result) {
            if (res.ok) { result.textContent = '已保存'; result.style.color = 'var(--accent, #4c9aff)'; }
            else { result.textContent = res.data?.error || '保存失败'; result.style.color = ''; }
          }
          if (!res.ok) addError('轮数设置保存失败：' + (res.data?.error || '未知错误'));
          btn.disabled = false;
        });
      });
    }

    function refreshRetryForm() {
      api('/api/config').then(function (res) {
        if (!res.ok) return;
        var cfg = res.data || {};
        var a = document.getElementById('retry-attempts');
        var m = document.getElementById('retry-mode');
        var i = document.getElementById('retry-interval');
        if (!a || !m || !i) return;
        a.value = cfg.retry_max_attempts || 5;
        m.value = cfg.retry_mode === 'fixed' ? 'fixed' : 'backoff';
        i.value = cfg.retry_interval_sec > 0 ? cfg.retry_interval_sec : 1;
      });
    }

    function bindRetryForm() {
      var btn = document.getElementById('retry-save');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var attempts = Math.max(1, Math.min(15, Number(document.getElementById('retry-attempts').value) || 5));
        var interval = Math.max(1, Math.min(60, Number(document.getElementById('retry-interval').value) || 1));
        var mode = document.getElementById('retry-mode').value;
        var result = document.getElementById('retry-result');
        btn.disabled = true;
        if (result) { result.textContent = '保存中…'; result.style.color = ''; }
        api('/api/config', {
          method: 'POST',
          body: { retry_max_attempts: attempts, retry_mode: mode, retry_interval_sec: interval }
        }).then(function (res) {
          if (result) {
            if (res.ok) { result.textContent = '已保存'; result.style.color = 'var(--accent, #4c9aff)'; }
            else { result.textContent = res.data?.error || '保存失败'; result.style.color = ''; }
          }
          if (!res.ok) addError('重试设置保存失败：' + (res.data?.error || '未知错误'));
          btn.disabled = false;
        });
      });
    }

    // ---------- MCP 服务 ----------
    function togglePlugin(name, enabled) {
      api('/api/plugins', { method: 'PATCH', body: { name: name, enabled: enabled } }).then(function (res) {
        if (!res.ok) { addError('切换失败：' + (res.data?.error || '未知错误')); return; }
        if (res.data.warning) addInfo(res.data.warning);
        renderMcpSettings();
      });
    }

    function deletePlugin(name) {
      return api('/api/plugins?name=' + encodeURIComponent(name), { method: 'DELETE' }).then(function (res) {
        if (!res.ok || (res.data && res.data.ok === false)) {
          addError('删除失败：' + (res.data?.error || '未知错误'));
          return;
        }
        renderMcpSettings();
      });
    }

    async function renderMcpSettings() {
      const box = $('#mcp-items');
      const empty = text => h('div', { class: 'mi-empty' }, text);
      render(empty('加载中…'), box);
      const res = await api('/api/plugins');
      const items = res.data?.items || [];
      render(!res.ok ? empty('插件列表加载失败，请确认服务正在运行') :
        items.length ? items.map(p => h(CFGSettings.Mcp, { key: p.name, plugin: p,
          toggle: () => togglePlugin(p.name, !p.configured), remove: () => deletePlugin(p.name) })) :
          empty('还没有 MCP 服务，切到「添加服务」新建一个'), box);
    }

    // ---------- 记忆管理 ----------
    function renderMemories(items) {
      async function edit(item) {
        const content = prompt('编辑记忆：', item.content)?.trim();
        if (!content || content === item.content) return;
        const res = await api('/api/memory', { method: 'PATCH', body: { id: item.id, content } });
        if (res.ok && res.data.ok) renderMemories(res.data.items);
        else addError('编辑失败：' + (res.data?.error || '未知错误'));
      }
      async function remove(item) {
        const res = await api('/api/memory?id=' + encodeURIComponent(item.id), { method: 'DELETE' });
        if (!res.ok || res.data.ok === false) addError('删除失败：' + (res.data?.error || '未知错误'));
        else loadMemories();
      }
      render(items?.length ? items.map(item => h(CFGSettings.Memory, { key: item.id, item,
        edit: () => edit(item), remove: () => remove(item) })) :
        h('div', { class: 'mem-empty' }, '还没有记忆。对话中让 AI「记住…」，或用上方输入框手动添加。'), $('#mem-items'));
    }

    function loadMemories() {
      api('/api/memory').then(function (res) {
        if (!res.ok) addError('记忆加载失败：' + (res.data?.error || '未知错误'));
        else renderMemories(res.data.items || []);
      });
    }

    // ---------- 技能管理 ----------
    const skillScopeLabels = { workspace: '工作区', global: '全局', compat: '兼容', builtin: '内置' };

    async function exportSkillZip(name) {
      const res = await download('/api/skills/export?name=' + encodeURIComponent(name), name + '.zip');
      if (!res.ok) showBanner(res.error || '导出技能失败', 'error');
    }

    function renderSkills(items) {
      render(items?.length ? items.map(skill => {
        const scope = skill.scope || 'workspace';
        const name = skill.name;
        return h(CFGSettings.Skill, { key: scope + '/' + name, skill, scopeLabel: skillScopeLabels[scope] || scope,
          edit: () => openSkillEditor(skill),
          exportSkill: () => exportSkillZip(name),
          async toggle(enabled) {
            const r = await api('/api/skills', { method: 'PATCH', body: { name, scope, enabled } });
            if (r.ok && r.data.ok) return true;
            showBanner('切换技能状态失败：' + (r.data.error || '未知错误'), 'error');
            return false;
          },
          async remove() {
            const r = await api('/api/skills?name=' + encodeURIComponent(name) + '&scope=' + encodeURIComponent(scope),
              { method: 'DELETE' });
            if (r.ok && r.data.ok) loadSkillsPage();
            else showBanner('删除技能失败：' + (r.data.error || '未知错误'), 'error');
          }
        });
      }) : h('div', { class: 'mem-empty' }, '当前还没有可用技能。可通过对话创建技能、点击右上角导入 .zip，或在工作区 .codeforge/skills/<名称>/SKILL.md 新增。'), $('#skill-items'));
    }

    function closeSkillEditor() {
      const ed = document.getElementById('skill-editor');
      if (!ed) return;
      ed.classList.add('hidden');
      render(null, ed);
    }

    function openSkillEditor(existing) {
      const ed = document.getElementById('skill-editor');
      if (!ed) return;
      const isEdit = !!(existing && existing.name);
      const scopeEl = document.getElementById('skill-import-scope');
      const defScope = (existing && existing.scope) || (scopeEl && scopeEl.value) || 'workspace';
      ed.classList.remove('hidden');
      render(null, ed);
      const refs = {};
      const bind = key => el => { refs[key] = el; };
      const field = (label, control) => h('label', { class: 'skill-editor-field' }, h('span', null, label), control);
      const item = existing || {};
      const input = (key, label, placeholder, value) => field(label, h('input', {
        type: 'text', ref: bind(key), placeholder, value: value || '', disabled: key === 'nameInp' && isEdit
      }));
      render(h(Fragment, null,
        h('div', { class: 'skill-editor-grid' },
          input('nameInp', '技能标识（name）', '例如 code-review（仅字母/数字/连字符）', item.name),
          field('保存层级', h('select', { ref: bind('scopeSel'), disabled: isEdit, value: defScope === 'global' ? 'global' : 'workspace' },
            h('option', { value: 'workspace' }, '工作区（workspace）'), h('option', { value: 'global' }, '全局（global）'))),
          input('dispInp', '显示名', '可选中文显示名', item.display_name !== item.name ? item.display_name : ''),
          input('trigInp', '触发词', '逗号分隔，如 审查, review', item.triggers?.join(', ')),
          input('hintInp', '建议模型', '可选建议模型 ID', item.model_hint),
          input('descInp', '描述', '一句话说明技能用途', item.description)),
        field('技能正文（SKILL.md）', h('textarea', { ref: bind('bodyTa'), value: item.body || '',
          placeholder: '编写技能正文（Markdown 指导步骤，支持 {{参数名}} 占位符）' })),
        h('div', { class: 'skill-editor-actions' },
          h('button', { type: 'button', class: 'btn', onClick: closeSkillEditor }, '取消'),
          h('button', { type: 'button', class: 'btn btn-primary', ref: bind('saveBtn'), onClick: save },
            isEdit ? '保存修改' : '创建技能'))), ed);
      const { nameInp, scopeSel, dispInp, trigInp, hintInp, descInp, bodyTa, saveBtn } = refs;
      function save() {
        const name = nameInp.value.trim();
        if (!name) { showBanner('请填写技能标识（name）', 'error'); nameInp.focus(); return; }
        const triggers = trigInp.value.split(/[,，]/).map(function (x) { return x.trim(); }).filter(Boolean);
        saveBtn.disabled = true;
        api('/api/skills', {
          method: 'POST',
          body: {
            name: name,
            scope: scopeSel.value,
            display_name: dispInp.value.trim(),
            description: descInp.value.trim(),
            triggers: triggers,
            model_hint: hintInp.value.trim(),
            enabled: isEdit ? !!existing.enabled : true,
            body: bodyTa.value
          }
        }).then(function (r) {
          const d = r.data || {};
          if (r.ok && d.ok) {
            showBanner((isEdit ? '已更新技能「' : '已创建技能「') + d.name + '」', 'info');
            closeSkillEditor();
            loadSkillsPage();
          } else {
            showBanner('保存技能失败：' + (d.error || '未知错误'), 'error');
          }
        }).then(function () { saveBtn.disabled = false; });
      }
      if (!isEdit) nameInp.focus(); else bodyTa.focus();
    }

    function loadSkillsPage() {
      api('/api/skills').then(function (r) {
        if (!r.ok) showBanner('技能列表加载失败：' + (r.data?.error || '未知错误'), 'error');
        renderSkills((r.data && r.data.items) || []);
      });
    }

    // ---------- 用量统计与系统自检 ----------
    function buildCostTable(title, bucket) {
      if (!bucket?.models?.length) return null;
      function row(m, name) {
        const cells = [name, Number(m.requests || 0), fmtTokens(m.input_tokens), fmtTokens(m.cached_tokens),
          fmtTokens(m.output_tokens), Number(m.cache_hit_percent || 0).toFixed(1) + '%'];
        return h('tr', { key: name }, cells.map(value => h('td', null, value)));
      }
      return h(Fragment, null,
        title && h('div', { class: 'cost-section-title' }, title),
        h('div', { class: 'cost-table-wrap' }, h('table', { class: 'cost-table' },
          h('thead', null, h('tr', null, ['模型', '请求', '输入', '缓存命中', '输出', '命中率'].map(t => h('th', null, t)))),
          h('tbody', null, bucket.models.map(m => row(m, m.model_id || '-'))),
          bucket.summary && h('tfoot', null, row(bucket.summary, '合计')))));
    }

    async function loadCostPanel() {
      const box = $('#cost-summary');
      if (!box) return;
      const empty = text => h('div', { class: 'cost-empty' }, text);
      render(empty('统计加载中…'), box);
      const sessionID = getSessionID();
      const qs = sessionID ? ('?session_id=' + encodeURIComponent(sessionID)) : '';
      const r = await api('/api/cost' + qs);
      if (!r.ok) return render(empty('用量统计加载失败'), box);
      const d = r.data || {};
      const session = buildCostTable('当前会话', d.session);
      const global = buildCostTable(session ? '全局累计' : '', d.global);
      render(session || global ? [session, global] : empty('暂无持久化模型用量记录（完成一轮对话后自动记录）'), box);
    }

    async function runDoctorCheck() {
      const box = $('#doctor-items');
      if (!box) return;
      const message = text => h('div', { class: 'cost-empty' }, text);
      render(message('正在执行系统自检…'), box);
      const r = await api('/api/doctor');
      render(!r.ok ? message('自检请求失败，请确认服务正在运行') :
        (r.data.checks || []).map(c => h('div', { key: c.name, class: 'diag-item' },
          h('span', { class: 'diag-dot ' + (c.status || 'ok') }),
          h('span', { class: 'diag-name' }, c.name), h('span', { class: 'diag-detail' }, c.detail))), box);
    }

    // ---------- 内置插件 ----------
    async function renderBuiltinPlugins() {
      const box = $('#builtin-items');
      const empty = text => h('div', { class: 'mi-empty' }, text);
      render(empty('加载中…'), box);
      const [res] = await Promise.all([api('/api/builtin-plugins'), getModelChoices().length || fetchModelChoices()]);
      const items = res.data?.items || [];
      render(!res.ok ? empty('插件列表加载失败，请确认服务正在运行') :
        items.length ? items.map(plugin => h(CFGSettings.Builtin, {
          key: plugin.id, plugin, choices: getModelChoices() || [],
          async save(patch) {
            const r = await api('/api/builtin-plugins', { method: 'PATCH', body: { id: plugin.id, ...patch } });
            if (r.ok && r.data.ok) return true;
            showBanner('保存插件设置失败：' + (r.data.error || '未知原因'), 'error');
            return false;
          }
        })) : empty('没有可用的内置插件'), box);
    }

    // ---------- 子智能体设置 ----------
    function setSubagentNote(msg, ok) {
      const el = document.getElementById('subagents-result');
      if (!el) return;
      el.className = 'settings-note' + (ok === true ? ' ok' : ok === false ? ' fail' : '');
      el.textContent = msg || '';
    }

    function syncSubagentLocks() {
      const on = document.getElementById('sub-enabled');
      if (!on) return;
      const enabled = on.checked;
      ['sub-max', 'sub-steps', 'sub-allow-write', 'sub-allow-delete', 'sub-allow-memory'].forEach(function (id) {
        document.getElementById(id).disabled = !enabled;
      });
      if (enabled && !document.getElementById('sub-allow-write').checked) {
        document.getElementById('sub-allow-delete').disabled = true;
      }
    }

    function stepsLabel(v, inheritVal) {
      if (!v) return '跟随主循环（' + inheritVal + ' 步）';
      return v + ' 步';
    }

    function applySubagentView(d) {
      const cap = d.max_allowed || 5;
      const max = d.max_concurrent || cap;
      document.getElementById('sub-enabled').checked = d.enabled !== false;
      const range = document.getElementById('sub-max');
      range.max = cap;
      range.value = max;
      document.getElementById('sub-max-cap').textContent = cap;
      document.getElementById('sub-max-val').textContent = max + ' 个';
      const eff = Number(d.steps_effective) || 0;
      const inheritVal = document.getElementById('sub-steps-inherit-val');
      if (inheritVal) inheritVal.textContent = eff;
      const stepsCap = Number(d.max_steps_allowed) || 60;
      const steps = document.getElementById('sub-steps');
      steps.max = stepsCap;
      steps.value = Number(d.max_steps) || 0;
      document.getElementById('sub-steps-val').textContent = stepsLabel(steps.value, eff);
      document.getElementById('sub-allow-write').checked = d.allow_write !== false;
      document.getElementById('sub-allow-delete').checked = d.allow_delete !== false;
      document.getElementById('sub-allow-memory').checked = d.allow_memory !== false;
      syncSubagentLocks();
    }

    function loadSubagentSettings() {
      if (!document.getElementById('sub-enabled')) return;
      setSubagentNote('加载中…');
      api('/api/subagents').then(function (res) {
        if (!res.ok) {
          setSubagentNote('子智能体设置加载失败：' + (res.data?.error || '请确认服务正在运行'), false);
          return;
        }
        applySubagentView(res.data || {});
        setSubagentNote('');
      });
    }

    function postSubagentSetting(patch, okMsg) {
      setSubagentNote('保存中…');
      return api('/api/subagents', { method: 'POST', body: patch }).then(function (res) {
        if (!res.ok) {
          setSubagentNote('保存失败：' + (res.data?.error || '未知错误'), false);
          return false;
        }
        if (res.data && res.data.settings) applySubagentView(res.data.settings);
        setSubagentNote(okMsg || '已保存', true);
        return true;
      });
    }

    // ---------- 归档管理 ----------
    function fmtArchDays(at) {
      if (!at) return '';
      const days = Math.floor((Date.now() / 1000 - at) / 86400);
      return days <= 0 ? '今天归档' : '已归档 ' + days + ' 天（满 10 天自动删除）';
    }

    function archSessionRow(s) {
      function menu(dots) {
        showInlineMenu(dots, [
          { label: '恢复到侧栏', fn: function () {
            api('/api/sessions', { method: 'PATCH', body: { id: s.id, archived: false } }).then(function (res) {
              if (!res.ok) { addError('恢复会话失败：' + (res.data?.error || '未知错误')); return; }
              loadArchived();
              loadSessionList();
            });
          } },
          { label: '永久删除', danger: true, confirmDelete: true, fn: function () {
            api('/api/sessions?id=' + encodeURIComponent(s.id), { method: 'DELETE' }).then(function (res) {
              if (!res.ok) { addError('永久删除失败：' + (res.data?.error || '未知错误')); return; }
              loadArchived();
              loadSessionList();
            });
          } },
        ]);
      }
      return h('div', { class: 'arch-item', key: s.id },
        h('div', { class: 'arch-main' }, h('div', { class: 'arch-title' }, s.title || '未命名会话'),
          h('div', { class: 'arch-meta' }, (s.message_count || 0) + ' 条消息')),
        h('span', { class: 'arch-days' }, fmtArchDays(s.archived_at)),
        h(SidebarButton, { title: '操作', dots: true, onClick: menu }));
    }

    function restoreWorkspace(ws, n) {
      api('/api/workspaces', { method: 'PATCH', body: { workspace: ws, archive: false } }).then(function (res) {
        if (!res.ok) { addError('恢复项目失败：' + (res.data?.error || '请重试')); return; }
        addInfo('已把 ' + (n ? n + ' 条' : '') + '会话恢复到侧栏');
        loadArchived();
        loadSessionList();
      });
    }

    function renderArchived(items) {
      const box = document.getElementById('archived-items');
      if (!items?.length) return render(h('div', { class: 'arch-empty' }, '没有已归档的会话。'), box);
      const groups = new Map();
      items.forEach(function (s) {
        const k = s.workspace || '';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      });
      render(Array.from(groups, ([ws, list]) => h('div', { key: ws, class: 'arch-group' },
        h('div', { class: 'arch-group-head' },
          h('span', { class: 'arch-group-name', title: ws || '新项目' }, wsDisplayName(ws, list[0] && list[0].workspace_name)),
          h('span', { class: 'arch-group-count' }, list.length + ' 条会话'),
          h('button', { type: 'button', class: 'arch-group-restore', title: '把该项目下全部已归档会话一次性恢复到侧栏',
            onClick: () => restoreWorkspace(ws, list.length) }, '恢复整个项目')),
        list.map(archSessionRow))), box);
    }

    function loadArchived() {
      api('/api/sessions?archived=1').then(function (res) {
        if (!res.ok) { addError('归档列表加载失败：' + (res.data?.error || '未知错误')); return; }
        renderArchived((res.data && res.data.items) || []);
      });
    }

    function bind(buildThinkingLevelsPicker) {
      bindNotifySwitch();
      bindMaxStepsForm();
      bindRetryForm();

      const mcpTypeSel = document.getElementById('mcp-f-type');
      function syncMcpFormByType() {
        const remote = mcpTypeSel && mcpTypeSel.value === 'mcp-http';
        function toggle(id, show) {
          const el = document.getElementById(id);
          if (el) el.classList.toggle('hidden', !show);
        }
        toggle('mcp-f-cmd-field', !remote);
        toggle('mcp-f-args-field', !remote);
        toggle('mcp-f-env-field', !remote);
        toggle('mcp-f-endpoint-field', remote);
      }
      if (mcpTypeSel) {
        mcpTypeSel.addEventListener('change', syncMcpFormByType);
        syncMcpFormByType();
      }
      setMcpFormSync?.(syncMcpFormByType);
      function setMcpPane(paneId) {
        const page = document.getElementById('page-mcp');
        if (!page) return;
        page.querySelectorAll('.mcp-tab').forEach(function (t) {
          t.classList.toggle('active', t.dataset.pane === paneId);
        });
        page.querySelectorAll('.mcp-pane').forEach(function (p) {
          p.classList.toggle('active', p.id === paneId);
        });
        if (paneId === 'mcp-pane-list') renderMcpSettings();
      }
      document.querySelectorAll('#page-mcp .mcp-tab').forEach(function (t) {
        t.addEventListener('click', function () { setMcpPane(t.dataset.pane); });
      });
      const mcpAddBtn = document.getElementById('mcp-f-add');
      if (mcpAddBtn) {
        mcpAddBtn.addEventListener('click', function () {
          const result = document.getElementById('mcp-f-result');
          function fail(msg) { result.className = 'mf-test-result fail'; result.textContent = msg; }
          const name = document.getElementById('mcp-f-name').value.trim();
          const displayName = document.getElementById('mcp-f-display').value.trim();
          const type = mcpTypeSel ? mcpTypeSel.value : 'mcp';
          const remote = type === 'mcp-http';
          const cmd = document.getElementById('mcp-f-cmd').value.trim();
          const endpoint = document.getElementById('mcp-f-endpoint').value.trim();
          const args = document.getElementById('mcp-f-args').value.trim();
          const envRaw = document.getElementById('mcp-f-env').value.trim();
          const desc = document.getElementById('mcp-f-desc').value.trim();
          if (!name) { fail('名称不能为空'); return; }
          if (remote) {
            if (!/^https?:\/\/\S+$/i.test(endpoint)) { fail('端点必须是以 http:// 或 https:// 开头的完整 URL'); return; }
          } else if (!cmd) {
            fail('本地（stdio）类型必须填写启动命令'); return;
          }
          const env = {};
          envRaw.split(/\s+/).forEach(function (kv) {
            const i = kv.indexOf('=');
            if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
          });
          result.className = 'mf-test-result';
          result.textContent = '添加中…';
          api('/api/plugins', {
            method: 'POST',
            body: {
              name: name, display_name: displayName, type: type,
              command: cmd, endpoint: endpoint,
              args: args ? args.split(/\s+/) : [],
              description: desc || (remote ? '远程 MCP 服务' : 'MCP 服务'),
              env: env
            }
          }).then(function (res) {
            const d = res.data || {};
            if (res.ok && d.ok) {
              document.getElementById('mcp-f-name').value = '';
              document.getElementById('mcp-f-display').value = '';
              document.getElementById('mcp-f-cmd').value = '';
              document.getElementById('mcp-f-endpoint').value = '';
              document.getElementById('mcp-f-args').value = '';
              document.getElementById('mcp-f-env').value = '';
              document.getElementById('mcp-f-desc').value = '';
              result.className = 'mf-test-result ok';
              result.textContent = d.warning || '已添加并热加载';
              renderMcpSettings();
              setMcpPane('mcp-pane-list');
            } else {
              fail(d.error || '添加失败');
            }
          });
        });
      }

      const memAddBtn = document.getElementById('mem-add');
      if (memAddBtn) {
        memAddBtn.addEventListener('click', function () {
          const inputEl = document.getElementById('mem-new');
          const v = inputEl.value.trim();
          if (!v) return;
          api('/api/memory', { method: 'POST', body: { content: v } }).then(function (res) {
            if (res.ok && res.data.ok) { inputEl.value = ''; renderMemories(res.data.items); }
            else addError('添加记忆失败：' + (res.data?.error || '未知错误'));
          });
        });
      }
      const memNew = document.getElementById('mem-new');
      if (memNew) memNew.addEventListener('keydown', function (e) { if (e.key === 'Enter') memAddBtn?.click(); });

      const skillNewBtn = document.getElementById('skill-new-btn');
      if (skillNewBtn) skillNewBtn.addEventListener('click', function () { openSkillEditor(null); });
      const skillImportBtn = document.getElementById('skill-import-btn');
      const skillImportFile = document.getElementById('skill-import-file');
      if (skillImportBtn && skillImportFile) {
        skillImportBtn.addEventListener('click', function () { skillImportFile.value = ''; skillImportFile.click(); });
        skillImportFile.addEventListener('change', function () {
          const f = skillImportFile.files && skillImportFile.files[0];
          if (!f) return;
          const scopeEl = document.getElementById('skill-import-scope');
          const scope = (scopeEl && scopeEl.value) || 'workspace';
          const fd = new FormData();
          fd.append('file', f);
          fd.append('scope', scope);
          api('/api/skills/import?scope=' + encodeURIComponent(scope), { method: 'POST', body: fd })
            .then(function (r) {
              const d = r.data || {};
              if (r.ok && d.ok) {
                showBanner('已导入技能「' + d.name + '」', 'info');
                loadSkillsPage();
              } else {
                showBanner('导入技能失败：' + (d.error || '未知错误'), 'error');
              }
            });
        });
      }

      document.getElementById('cost-refresh')?.addEventListener('click', loadCostPanel);
      document.getElementById('doctor-run')?.addEventListener('click', runDoctorCheck);

      const on = document.getElementById('sub-enabled');
      if (on) {
        on.addEventListener('change', function () {
          const want = on.checked;
          on.disabled = true;
          postSubagentSetting({ enabled: want }, want ? '已启用多智能体协作' : '已关闭多智能体协作')
            .then(function (ok) {
              if (!ok) on.checked = !want;
              on.disabled = false;
              syncSubagentLocks();
            });
        });
        const range = document.getElementById('sub-max');
        const val = document.getElementById('sub-max-val');
        range.addEventListener('input', function () { val.textContent = range.value + ' 个'; });
        range.addEventListener('change', function () {
          postSubagentSetting({ max_concurrent: Number(range.value) }, '并发上限已设为 ' + range.value + ' 个')
            .then(function (ok) { if (!ok) loadSubagentSettings(); });
        });
        const steps = document.getElementById('sub-steps');
        const stepsVal = document.getElementById('sub-steps-val');
        const effNow = function () {
          return Number(document.getElementById('sub-steps-inherit-val').textContent) || 0;
        };
        steps.addEventListener('input', function () {
          stepsVal.textContent = stepsLabel(Number(steps.value) || 0, effNow());
        });
        steps.addEventListener('change', function () {
          const raw = Number(steps.value);
          const n = isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
          steps.value = n;
          const msg = n ? '单任务步数上限已设为 ' + n + ' 步' : '已改为跟随主循环的步数上限';
          postSubagentSetting({ max_steps: n }, msg).then(function (ok) { if (!ok) loadSubagentSettings(); });
        });
        [['sub-allow-write', 'allow_write', '写入文件'],
         ['sub-allow-delete', 'allow_delete', '删除文件'],
         ['sub-allow-memory', 'allow_memory', '写入记忆']].forEach(function (pair) {
          const el = document.getElementById(pair[0]);
          el.addEventListener('change', function () {
            const patch = {};
            patch[pair[1]] = el.checked;
            postSubagentSetting(patch, (el.checked ? '已允许子智能体' : '已禁止子智能体') + pair[2])
              .then(function (ok) { if (!ok) el.checked = !el.checked; syncSubagentLocks(); });
          });
        });
      }

      const hookPage = (page, fn) => {
        settingsOverlay.querySelectorAll('.nav-item[data-page="' + page + '"]').forEach(n => n.addEventListener('click', fn));
      };
      hookPage('memory', loadMemories);
      hookPage('skills', loadSkillsPage);
      hookPage('general', loadCostPanel);
      hookPage('mcp', renderMcpSettings);
      hookPage('builtin', renderBuiltinPlugins);
      hookPage('subagents', loadSubagentSettings);
      hookPage('archived', loadArchived);

      return {
        refreshAllGeneral() {
          refreshNotifySwitch();
          refreshRetryForm();
          refreshMaxStepsForm();
          refreshThinkingLevelsForm(buildThinkingLevelsPicker);
          loadCostPanel();
        }
      };
    }

    return {
      bind,
      loadCostPanel,
      runDoctorCheck,
      renderMemories,
      loadMemories,
      openSkillEditor,
      closeSkillEditor,
      renderSkills,
      loadSkillsPage,
      renderMcpSettings,
      togglePlugin,
      deletePlugin,
      renderBuiltinPlugins,
      loadSubagentSettings,
      renderArchived,
      loadArchived
    };
  }

  root.CFGSettingsPages = { create };
})(globalThis);
