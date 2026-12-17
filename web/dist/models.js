// 模型管理：供应商 ▸ 模型 ▸ 详情 三栏与批量操作视图。
(function (root) {
  'use strict';

  const ALL = '__all__'; // 「全部模型」伪分组
  const CTX_PRESETS_IN = [1048576, 524288, 262144, 131072]; // 1M / 512K / 256K / 128K
  const CTX_PRESETS_OUT = [393216, 262144, 131072];        // 384K / 256K / 128K

  function create(deps) {
    const {
      $, h, render, Fragment, api, CFGApp,
      showBanner, buildThinkingLevelsPicker, loadModels, resetModelsCache
    } = deps;

    const state = {
      modelsCache: [],
      providersCache: [],
      activeModelId: '',
      provSel: ALL,
      provNameFilter: '',
      modelNameFilter: '',
      modelSel: '',
      detailMode: '',
      batchMode: false,
      batchSel: {},
      batchPanelKind: '',
      lastListIds: []
    };

    function $$(sel, rootEl) { return Array.prototype.slice.call((rootEl || document).querySelectorAll(sel)); }
    function el(tag, cls, text) {
      var e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined && text !== null) e.textContent = text;
      return e;
    }
    function button(text, cls, fn) {
      var b = el('button', cls, text);
      b.type = 'button';
      if (fn) b.addEventListener('click', fn);
      return b;
    }
    function mkInput(type, value, placeholder) {
      var i = el('input');
      i.type = type;
      if (value) i.value = value;
      if (placeholder) i.placeholder = placeholder;
      return i;
    }
    function field(label, control, wide = false, ref) {
      return h('label', { class: 'f-field' + (wide ? ' wide' : ''), ref }, h('span', null, label), control);
    }
    function controlHost(node) {
      return h('span', { style: { display: 'contents' }, ref: host => { if (host) host.appendChild(node); } });
    }
    function protocolSelect(ref, current) {
      return h('select', { ref, value: current === 'anthropic' ? 'anthropic' : 'openai' },
        h('option', { value: 'openai' }, 'OpenAI'), h('option', { value: 'anthropic' }, 'Anthropic'));
    }
    function modelLimits(ctxIn, ctxOut, vision, video, rpm, ref) {
      return h(Fragment, null,
        h('div', { class: 'ctx-pair' }, field('上下文 · 输入', controlHost(ctxIn.node)),
          field('上下文 · 输出', controlHost(ctxOut.node))),
        field('图片能力', controlHost(vision.node)), field('视频能力', controlHost(video.node)),
        field('每分钟请求上限（RPM）', h('input', {
          type: 'number', ref, value: rpm > 0 ? String(rpm) : '', placeholder: '留空或 0 = 不限制'
        })));
    }
    function fmtCtx(n) {
      n = Number(n) || 0;
      if (n >= 1000000) return (n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
      if (n >= 1000) return Math.round(n / 1000) + 'K';
      return String(n);
    }
    function fmtCtxSlot(n) {
      n = Number(n) || 0;
      if (n >= 1048576 && n % 1048576 === 0) return (n / 1048576) + 'M';
      if (n >= 1024 && n % 1024 === 0) return (n / 1024) + 'K';
      return String(n);
    }
    function setNote(node, ok, msg) {
      if (!node) return;
      node.className = 'note' + (ok === true ? ' ok' : ok === false ? ' fail' : '');
      node.textContent = msg || '';
    }

    function loadLibrary() {
      return api('/api/models/list').then(function (res) {
        var d = res.data || {};
        state.modelsCache = d.models || [];
        state.providersCache = d.providers || [];
        state.activeModelId = d.active || '';
        return d;
      });
    }
    function findProvider(id) {
      for (var i = 0; i < state.providersCache.length; i++) {
        if (state.providersCache[i].id === id) return state.providersCache[i];
      }
      return null;
    }
    function modelsOfProvider(pid) {
      return state.modelsCache.filter(function (m) { return (m.provider_id || '') === pid; });
    }
    function providerKeyLabel(p) {
      if (!p) return '未设置';
      if (p.key_source === 'env') return p.key_name ? ('环境变量 ' + p.key_name) : '未设置环境变量';
      if (p.key_plain) return p.key_plain;
      return p.key_set ? '已保存（留空保持不变）' : '未设置';
    }
    function m3Show(pane) {
      var m3 = $('#m3');
      if (!m3) return;
      m3.classList.toggle('show-prov', pane === 'prov');
      m3.classList.toggle('show-models', pane === 'models');
      m3.classList.toggle('show-detail', pane === 'detail');
    }

    function buildCtxPicker(current, presets, fallback) {
      const node = el('span', 'ctx-pick');
      let value = String(Number(current) || fallback);
      function update(next) {
        value = next;
        render(h(Fragment, null,
          h('input', { type: 'number', class: 'ctx-num', value, onInput: e => update(e.currentTarget.value) }),
          h('span', { class: 'ctx-chips' }, presets.map(v => h('button', {
            key: v, type: 'button', class: 'ctx-chip' + (Number(value) === v ? ' on' : ''),
            'data-v': v, title: fmtCtxSlot(v) + ' = ' + v + ' tokens', onClick: () => update(String(v))
          }, fmtCtxSlot(v))))), node);
      }
      update(value);
      return { node, value: () => Number(value) || fallback, set: v => update(String(Number(v) || fallback)) };
    }

    function buildCapSeg(which, value, batch = false) {
      const node = el('div', 'key-seg cap');
      const choices = [['unset', '不声明', null], ['yes', '支持', true], ['no', '不支持', false]];
      if (batch) choices.unshift(['keep', '不修改', undefined]);
      let selState = batch ? undefined : value ?? null;
      function select(next) {
        selState = next;
        render(choices.map(([id, text, option]) => h('button', {
          key: id, type: 'button', 'data-cap': id, 'aria-pressed': String(selState === option),
          class: selState === option ? 'active' : '', onClick: () => select(option)
        }, text)), node);
      }
      select(selState);
      return { node, get: () => selState };
    }

    function buildKeyControl(p) {
      const node = el('div', 'key-row');
      let src = p?.key_source === 'plain' ? 'plain' : 'env';
      let envIn, plainIn, visible = false, touched = false;
      function mode(id, label) {
        return h('button', { type: 'button', class: src === id ? 'active' : '', 'aria-pressed': String(src === id),
          onClick: () => {
            if (id === src) return;
            src = id;
            touched = true;
            visible = false;
            draw();
          } }, label);
      }
      function draw() {
        const hasKey = !!(plainIn ? plainIn.value : p?.key_plain);
        if (!hasKey) visible = false;
        render([
          h('div', { class: 'key-seg' }, mode('env', '环境变量'), mode('plain', '明文密钥')),
          h('input', { type: 'text', hidden: src !== 'env', ref: e => { envIn = e; },
            placeholder: '变量名，如 CODEFORGE_API_KEY', onInput: () => { touched = true; } }),
          h('span', { class: 'key-eye-wrap', hidden: src !== 'plain' },
            h('input', { type: visible ? 'text' : 'password', ref: e => { plainIn = e; }, autoComplete: 'off',
              placeholder: p?.key_set && !p.key_plain ? '已保存（留空保持不变）' : 'sk-... 或 ${VAR}',
              onInput: () => { touched = true; draw(); } }),
            h('button', { type: 'button', class: 'key-eye', hidden: !hasKey,
              onClick: () => { visible = !visible; draw(); } }, visible ? '隐藏' : '显示'))
        ], node);
      }
      draw();
      envIn.value = p?.key_name || '';
      plainIn.value = p?.key_plain || '';
      return {
        node,
        resetForProvider(variable) {
          plainIn.value = '';
          envIn.value = variable;
          touched = true;
          visible = false;
          draw();
        },
        source: () => src, name: () => envIn.value.trim(), value: () => plainIn.value, touched: () => touched
      };
    }

    function ProviderRow({ id, label, count, sub, disabled, manageable }) {
      const active = state.provSel === id;
      function choose() {
        state.provSel = id;
        state.modelSel = '';
        renderProvSide();
        renderModelList();
        renderDetailEmpty();
        m3Show('models');
      }
      return h('div', { class: 'prov-item' + (active ? ' active' : '') },
        h('button', { type: 'button', class: 'prov-select', 'aria-current': active ? 'true' : null, onClick: choose },
          h('span', { class: 'pv-dot' + (disabled ? ' off' : '') }),
          h('span', { class: 'pv-name', title: sub }, label), h('span', { class: 'pv-cnt' }, count)),
        manageable && h('button', { type: 'button', class: 'pv-gear', title: '编辑供应商连接信息',
          'aria-label': '编辑供应商 ' + label, onClick: () => openProviderDetail(id) }, '编辑'));
    }

    function renderProvSide() {
      const box = $('#m-prov-list');
      if (!box) return;
      const q = state.provNameFilter.trim().toLowerCase();
      const rows = [];
      function provItem(id, label, count, opts = {}) {
        if (q && !label.toLowerCase().includes(q) && !(opts.sub || '').toLowerCase().includes(q)) return;
        rows.push(h(ProviderRow, { key: id, id, label, count, ...opts }));
      }
      provItem(ALL, '全部模型', state.modelsCache.length);
      const unattached = modelsOfProvider('');
      if (unattached.length) provItem('', '未归属供应商', unattached.length, { sub: '各条目自带连接信息', disabled: true });
      for (const p of state.providersCache) {
        provItem(p.id, p.name || p.id, modelsOfProvider(p.id).length, {
          disabled: p.disabled, sub: p.base_url, manageable: true
        });
      }
      render(rows.length ? rows : h('div', { class: 'list-empty' }, q ? '没有匹配的供应商' : '还没有供应商'), box);
    }

    function currentGroupModels() {
      if (state.provSel === ALL) return state.modelsCache.slice();
      return state.modelsCache.filter(function (m) { return (m.provider_id || '') === state.provSel; });
    }

    function renderModelList() {
      var box = $('#m-model-list');
      if (!box) return;

      var title = '全部模型', sub = '';
      if (state.provSel === ALL) {
        var provCount = state.providersCache.length;
        sub = state.modelsCache.length + ' 个模型 · 来自 ' + provCount + ' 个供应商与 ' +
          modelsOfProvider('').length + ' 条未归属条目';
      } else if (state.provSel === '') {
        title = '未归属供应商';
        sub = '连接信息写在各条目上';
      } else {
        var p = findProvider(state.provSel);
        title = p ? (p.name || p.id) : '供应商';
        if (p) sub = p.base_url + (p.disabled ? ' · 已停用' : '');
      }
      $('#m-main-title').textContent = title;
      $('#m-main-sub').textContent = sub;
      var discBtn = $('#m-disc');
      discBtn.disabled = !(state.provSel && state.provSel !== ALL && findProvider(state.provSel));
      discBtn.title = discBtn.disabled ? '先选中一个供应商，再获取其上游模型列表' : '向该供应商上游请求模型列表';

      var list = currentGroupModels();
      var q = state.modelNameFilter.trim().toLowerCase();
      if (q) {
        list = list.filter(function (m) {
          return (m.id || '').toLowerCase().indexOf(q) >= 0 ||
            (m.name || '').toLowerCase().indexOf(q) >= 0;
        });
      }
      list.sort(function (a, b) {
        var aa = a.id === state.activeModelId ? 0 : 1;
        var bb = b.id === state.activeModelId ? 0 : 1;
        return aa - bb;
      });

      state.lastListIds = list.map(function (m) { return m.id; });

      render(list.length ? list.map(m => h(ModelRow, { key: m.id, model: m })) :
        h('div', { class: 'list-empty' }, q ? '没有匹配的模型' :
          (state.modelsCache.length ? '该分组下没有模型' : '还没有模型：点右上角「＋ 添加模型」新建')), box);
      batchSyncBar();
    }

    function ModelRow({ model: m }) {
      const current = m.id === state.activeModelId;
      const checked = state.batchMode && !!state.batchSel[m.id];
      function select() {
        if (!state.batchMode) return openModelDetail(m.id);
        if (checked) delete state.batchSel[m.id]; else state.batchSel[m.id] = true;
        renderModelList();
      }
      const badge = (cls, text) => h('span', { class: cls }, text);
      const provider = m.provider_id && findProvider(m.provider_id);
      let meta = m.id + ' · 上下文 ' + fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out);
      if (m.rpm > 0) meta += ' · 限 ' + m.rpm + ' RPM';
      if (state.provSel === ALL) meta += ' · ' + (provider ? provider.name || m.provider_id : '未归属');
      return h('div', { class: 'mrow' + (state.batchMode ? ' batch' : m.id === state.modelSel ? ' active' : '') +
        (checked ? ' sel' : ''), onClick: select },
        state.batchMode && h('input', { type: 'checkbox', class: 'row-check', checked,
          'aria-label': m.name || m.id, onClick: e => e.stopPropagation(), onChange: select }),
        h('div', { class: 'mrow-main' },
          h('div', { class: 'mrow-name' }, m.name || m.id,
            current && badge('badge accent', '当前'), m.vision === true && badge('badge ok', '图'),
            m.video === true && badge('badge ok', '视频')),
          h('div', { class: 'mrow-id' }, meta)),
        h('div', { class: 'mrow-side' }, badge('badge ' + (m.key_set ? 'ok' : 'err'), m.key_set ? '密钥✓' : '无密钥'),
          !current && h('button', { type: 'button', class: 'btn small',
            onClick: e => { e.stopPropagation(); applyModel(m.id); } }, '设为当前')));
    }

    function batchSelectedIds() {
      return Object.keys(state.batchSel).filter(function (id) {
        return state.modelsCache.some(function (m) { return m.id === id; });
      });
    }
    function batchSyncBar() {
      if (state.batchPanelKind === 'del') renderBatchDelete($('#m-batch-panel'));
      var ids = batchSelectedIds();
      var cnt = $('#m-batch-count');
      if (cnt) cnt.textContent = '已选 ' + ids.length + ' 项';
      var all = $('#m-batch-all');
      if (all) all.checked = state.lastListIds.length > 0 && state.lastListIds.every(function (id) { return !!state.batchSel[id]; });
    }
    function setBatchMode(on) {
      state.batchMode = on;
      state.batchSel = {};
      state.batchPanelKind = '';
      var btn = $('#m-batch');
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? '退出批量' : '批量管理';
      $('#m-batch-bar').classList.toggle('hidden', !on);
      $('#m-batch-panel').classList.add('hidden');
      render(null, $('#m-batch-panel'));
      renderModelList();
      batchSyncBar();
    }

    function batchBodyFor(m, patch) {
      var body = {
        name: m.name || m.id,
        id: m.id,
        model: m.id,
        ctx_in: patch.ctx_in !== undefined ? patch.ctx_in : (m.ctx_in || 0),
        ctx_out: patch.ctx_out !== undefined ? patch.ctx_out : (m.ctx_out || 0),
        rpm: patch.rpm !== undefined ? patch.rpm : Math.max(0, m.rpm || 0),
        thinking_levels: Array.isArray(m.thinking_levels) ? m.thinking_levels : []
      };
      var vis = patch.vision !== undefined ? patch.vision : m.vision;
      var vid = patch.video !== undefined ? patch.video : m.video;
      if (vis === true || vis === false) body.vision = vis;
      if (vid === true || vid === false) body.video = vid;
      if (m.provider_id) {
        body.provider_id = m.provider_id;
        body.protocol = '';
        body.inherit_key = true;
      } else {
        body.provider_id = '';
        body.base_url = m.base_url || '';
        body.protocol = m.protocol || 'openai';
        body.key_source = m.key_source || 'env';
        body.key_name = m.key_name || '';
      }
      return body;
    }

    function batchApply(patch, noteEl) {
      var ids = batchSelectedIds();
      if (!ids.length) { setNote(noteEl, false, '先勾选要修改的模型'); return Promise.resolve(); }
      var done = 0, fail = 0;
      setNote(noteEl, null, '应用中 0/' + ids.length + '…');
      var chain = Promise.resolve();
      ids.forEach(function (id) {
        chain = chain.then(function () {
          var m = state.modelsCache.filter(function (x) { return x.id === id; })[0];
          if (!m) return null;
          return api('/api/models/save', { method: 'POST', body: batchBodyFor(m, patch) }).then(function (res) {
            done++;
            if (!res.data.ok) fail++;
            setNote(noteEl, null, '应用中 ' + done + '/' + ids.length + '…');
          });
        });
      });
      return chain.then(function () {
        var ok = ids.length - fail;
        setNote(noteEl, fail ? false : true, fail
          ? ('完成：成功 ' + ok + ' 个，失败 ' + fail + ' 个')
          : ('已更新 ' + ok + ' 个模型'));
        showBanner(fail ? ('批量保存：成功 ' + ok + ' 个，失败 ' + fail + ' 个')
          : ('已更新 ' + ok + ' 个模型'), fail ? 'error' : undefined);
        return refreshModelViews();
      });
    }

    function batchDelete(noteEl) {
      var ids = batchSelectedIds();
      if (!ids.length) { setNote(noteEl, false, '先勾选要删除的模型'); return; }
      var done = 0, fail = 0;
      setNote(noteEl, null, '删除中 0/' + ids.length + '…');
      var chain = Promise.resolve();
      ids.forEach(function (id) {
        chain = chain.then(function () {
          return api('/api/models/delete', { method: 'POST', body: { model: id } }).then(function (res) {
            done++;
            if (!res.data.ok) fail++;
            setNote(noteEl, null, '删除中 ' + done + '/' + ids.length + '…');
          });
        });
      });
      chain.then(function () {
        var ok = ids.length - fail;
        setNote(noteEl, fail ? false : true, fail
          ? ('完成：成功 ' + ok + ' 个，失败 ' + fail + ' 个')
          : ('已删除 ' + ok + ' 个模型'));
        showBanner(fail ? ('批量删除：成功 ' + ok + ' 个，失败 ' + fail + ' 个')
          : ('已删除 ' + ok + ' 个模型'), fail ? 'error' : undefined);
        ids.forEach(function (id) { delete state.batchSel[id]; });
        if (ids.indexOf(state.modelSel) >= 0) { state.detailMode = ''; renderDetailEmpty(); }
        refreshModelViews();
      });
    }

    function buildCapSeg4() {
      return buildCapSeg('batch', undefined, true);
    }

    function batchChips(presets, target) {
      return h('span', { class: 'bp-chips' }, presets.map(v => h('button', {
        type: 'button', class: 'ctx-chip', title: v + ' tokens', onClick: () => { target().value = String(v); }
      }, fmtCtxSlot(v))));
    }

    function toggleBatchPanel(kind) {
      const panel = $('#m-batch-panel');
      state.batchPanelKind = state.batchPanelKind === kind ? '' : kind;
      panel.classList.toggle('hidden', !state.batchPanelKind);
      render(null, panel);
      if (!state.batchPanelKind) return;

      let note, rpmIn;
      const controls = [];
      const row = (label, ...children) => h('div', { class: 'bp-row' }, h('span', { class: 'bp-label' }, label), children);
      const number = (ref, placeholder) => h('input', { type: 'number', ref, placeholder });
      let apply;
      if (kind === 'ctx') {
        let input, output;
        controls.push(row('输入上下文', number(e => { input = e; }, '留空 = 不改'), batchChips(CTX_PRESETS_IN, () => input)),
          row('输出上下文', number(e => { output = e; }, '留空 = 不改'), batchChips(CTX_PRESETS_OUT, () => output)));
        apply = () => {
          const patch = {};
          if (input.value.trim()) patch.ctx_in = Math.max(1, parseInt(input.value, 10) || 0);
          if (output.value.trim()) patch.ctx_out = Math.max(1, parseInt(output.value, 10) || 0);
          if (!Object.keys(patch).length) return setNote(note, false, '请填写输入或输出上下文');
          batchApply(patch, note);
        };
      } else if (kind === 'rpm') {
        controls.push(row('每分钟上限', number(e => { rpmIn = e; }, '留空 = 不改；0 = 取消限制')));
        apply = () => {
          if (!rpmIn.value.trim()) return setNote(note, false, '填一个数值再应用（0 = 取消限制）');
          batchApply({ rpm: Math.max(0, parseInt(rpmIn.value, 10) || 0) }, note);
        };
      } else if (kind === 'cap') {
        const vis = buildCapSeg4(), vid = buildCapSeg4();
        controls.push(row('图片能力', controlHost(vis.node)), row('视频能力', controlHost(vid.node)));
        apply = () => {
          const patch = {};
          if (vis.get() !== undefined) patch.vision = vis.get();
          if (vid.get() !== undefined) patch.video = vid.get();
          if (!Object.keys(patch).length) return setNote(note, false, '两项均为「不修改」');
          batchApply(patch, note);
        };
      } else if (kind === 'del') {
        return renderBatchDelete(panel);
      } else return;
      render([...controls, h('div', { class: 'bp-actions' },
        h('button', { class: 'btn primary small', type: 'button', onClick: apply }, '应用到选中'),
        h('span', { class: 'note', ref: e => { note = e; } }))], panel);
    }

    function renderBatchDelete(panel) {
      const ids = batchSelectedIds();
      let note;
      const tip = !ids.length ? '还没有勾选任何模型。' : '将删除选中的 ' + ids.length + ' 个模型，不可撤销。' +
        (ids.includes(state.activeModelId) ? '其中包含当前生效模型：只从列表移除，当前对话不受影响。' : '');
      render(h(Fragment, null, h('div', { class: 'bp-row' }, tip),
        h('div', { class: 'bp-actions' },
          h('button', { type: 'button', class: 'btn danger-ghost small', disabled: !ids.length,
            onClick: e => { e.currentTarget.disabled = true; batchDelete(note); } }, '确认删除 ' + ids.length + ' 个'),
          h('span', { class: 'note', ref: e => { note = e; } }))), panel);
    }

    function refreshModelViews() {
      resetModelsCache();
      return loadLibrary().then(function () {
        if (state.provSel !== ALL && state.provSel !== '' && !findProvider(state.provSel)) state.provSel = ALL;
        renderProvSide();
        renderModelList();
        ensureDetailStillValid();
        return loadModels();
      });
    }
    function ensureDetailStillValid() {
      if (state.detailMode === 'model' && state.modelSel) {
        var hit = state.modelsCache.filter(function (m) { return m.id === state.modelSel; })[0];
        if (!hit) { renderDetailEmpty(); return; }
        if ($('#m-detail .d-form')) return;
        openModelDetail(state.modelSel);
      }
    }
    function loadModelViews() {
      return loadLibrary().then(function () {
        renderProvSide();
        renderModelList();
        if (state.detailMode) {
          ensureDetailStillValid();
        } else {
          renderDetailEmpty();
          m3Show('prov');
        }
      });
    }

    function applyModel(id) {
      api('/api/models/apply', { method: 'POST', body: { model: id } }).then(function (res) {
        if (!res.data.ok) { showBanner('应用失败：' + (res.data.error || '未知错误'), 'error'); return; }
        showBanner('已切换为「' + id + '」');
        refreshModelViews();
      });
    }

    function renderDiscovery(node, filter, items, selected, sync) {
      const query = filter.trim().toLowerCase();
      const shown = items.filter(m => !query || m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query));
      render(shown.length ? shown.map(m => h('label', { key: m.id, class: 'disc-item' + (m.in_library ? ' added' : '') },
        h('input', { type: 'checkbox', checked: !!selected[m.id], disabled: !!m.in_library, onChange: e => {
          if (e.currentTarget.checked) selected[m.id] = true;
          else delete selected[m.id];
          sync();
        } }),
        h('span', { class: 'disc-id' }, m.id),
        m.name && m.name !== m.id && h('span', { class: 'disc-name' }, m.name),
        m.in_library && h('span', { class: 'disc-badge' }, '已在库'))) :
        h('div', { class: 'disc-empty' }, items.length ? '没有匹配的模型' : '没有可添加的模型'), node);
      sync();
    }

    function renderDetailEmpty() {
      state.detailMode = '';
      state.modelSel = '';
      var box = $('#m-detail');
      if (!box) return;
      box.innerHTML = '';
      box.appendChild(el('div', 'm3-empty',
        '从中间列表选择一个模型查看详情，或点「＋ 添加模型」新建。'));
    }

    function detailHead(box, title, sub) {
      var head = el('div', 'd-head');
      head.appendChild(button('‹', 'btn icon d-back', function () { m3Show('models'); }));
      head.appendChild(el('div', 'd-head-title', title));
      box.appendChild(head);
      if (sub) box.appendChild(el('div', 'd-head-sub', sub));
      return head;
    }

    function openModelDetail(id) {
      var m = state.modelsCache.filter(function (x) { return x.id === id; })[0];
      if (!m) return;
      state.detailMode = 'model';
      state.modelSel = id;
      renderModelList();
      m3Show('detail');

      var box = $('#m-detail');
      box.innerHTML = '';
      var prov = m.provider_id ? findProvider(m.provider_id) : null;
      detailHead(box, m.name || m.id, m.id + (prov ? ' · 供应商：' + (prov.name || prov.id) : ' · 未归属供应商'));

      const form = el('div', 'd-form');
      let nameIn, idIn, rpmIn;
      var ctxIn = buildCtxPicker(m.ctx_in, CTX_PRESETS_IN, 262144);
      var ctxOut = buildCtxPicker(m.ctx_out, CTX_PRESETS_OUT, 131072);
      const vision = buildCapSeg('vision', m.vision);
      const video = buildCapSeg('video', m.video);
      const thinkCtl = buildThinkingLevelsPicker(m.thinking_levels || [], { allowInherit: true });
      const keyCtl = buildKeyControl(prov || m);
      const keyLabel = prov ? 'API Key / 环境变量（供应商「' + (prov.name || prov.id) + '」共享，修改影响其下所有模型）'
        : 'API Key / 环境变量（写在本模型条目上）';
      render(h(Fragment, null,
        field('显示名称', h('input', { type: 'text', ref: e => { nameIn = e; }, value: m.name || '', placeholder: '界面显示的名称' })),
        field('模型 id', h('input', { type: 'text', ref: e => { idIn = e; }, value: m.id, placeholder: '如 gpt-4o' })),
        modelLimits(ctxIn, ctxOut, vision, video, m.rpm, e => { rpmIn = e; }),
        field('思考强度档位（可选覆盖）', controlHost(thinkCtl.node), true),
        field(keyLabel, controlHost(keyCtl.node), true)), form);
      const box2 = box;
      box.appendChild(form);

      var inherit = el('div', 'me-inherit',
        prov ? ('连接信息继承自「' + (prov.name || prov.id) + '」\n' + prov.base_url)
          : ('连接信息写在本条目上\n' + (m.base_url || '—')));
      inherit.style.whiteSpace = 'pre-wrap';
      box2.appendChild(inherit);

      var acts = el('div', 'd-actions');
      var note = el('span', 'note');
      acts.appendChild(note);
      var testBtn = button('测试连接', 'btn ghost', function () {
        setNote(note, null, '测试中…（通过后逐档探测上下文，可能要几十秒）');
        var body = collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl, thinkCtl);
        if (prov) {
          body.key_source = keyCtl.source();
          body.key_name = keyCtl.name();
          body.key_value = keyCtl.value();
        }
        body.probe_context = true;
        api('/api/models/test', { method: 'POST', body: body }).then(function (res) {
          var d = res.data || {};
          if (!d.ok) { setNote(note, false, '失败：' + (d.error || '未知错误')); return; }
          var probe = d.probe || {};
          var got = Number(probe.ctx_in) || 0;
          var extra = got > 0 ? ('；探测到上下文 ≈ ' + fmtCtx(got)) : ('；上下文未探到：' + (probe.note || '上游未给出长度信号'));
          setNote(note, true, '连接成功' + extra);
          if (got > 0) ctxIn.set(got);
        });
      });
      var delBtn = button('删除模型', 'btn danger-ghost', function () {
        var confirmBtn = button('确认删除', 'btn confirming', function () {
          confirmBtn.disabled = true;
          api('/api/models/delete', { method: 'POST', body: { model: m.id } }).then(function (res) {
            if (!res.data.ok) {
              confirmBtn.disabled = false;
              setNote(note, false, '删除失败：' + (res.data.error || '未知错误'));
              return;
            }
            showBanner('已删除模型「' + m.id + '」');
            state.detailMode = '';
            renderDetailEmpty();
            refreshModelViews();
          });
        });
        var cancelBtn = button('取消', 'btn ghost', function () {
          acts.replaceChild(delBtn, confirmBtn);
          acts.removeChild(cancelBtn);
        });
        acts.replaceChild(confirmBtn, delBtn);
        acts.appendChild(cancelBtn);
      });
      var saveBtn = button('保存修改', 'btn primary', function () {
        var body = collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl, thinkCtl);
        if (!body.id) { setNote(note, false, '模型 id 不能为空'); return; }
        saveBtn.disabled = true;
        setNote(note, null, '保存中…');
        var doSave = function () {
          api('/api/models/save', { method: 'POST', body: body }).then(function (res) {
            if (!res.data.ok) { setNote(note, false, res.data.error || '保存失败'); saveBtn.disabled = false; return; }
            setNote(note, true, '已保存');
            refreshModelViews();
            saveBtn.disabled = false;
          });
        };
        if (prov && keyCtl.touched()) {
          api('/api/providers/save', { method: 'POST', body: {
            id: prov.id,
            name: prov.name || prov.id,
            base_url: prov.base_url || '',
            protocol: prov.protocol || 'openai',
            key_source: keyCtl.source(),
            key_name: keyCtl.name(),
            key_value: keyCtl.value(),
            key_touched: true,
            disabled: !!prov.disabled
          } }).then(function (res) {
            if (!res.data.ok) {
              setNote(note, false, '供应商密钥保存失败：' + (res.data.error || '未知错误'));
              saveBtn.disabled = false;
              return;
            }
            doSave();
          });
          return;
        }
        doSave();
      });
      acts.appendChild(testBtn);
      acts.appendChild(delBtn);
      acts.appendChild(saveBtn);
      box2.appendChild(acts);
    }

    function collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl, thinkCtl) {
      var id = idIn.value.trim();
      var body = {
        name: nameIn.value.trim(),
        id: id,
        model: id,
        ctx_in: ctxIn.value(),
        ctx_out: ctxOut.value(),
        rpm: Math.max(0, parseInt(rpmIn.value, 10) || 0),
        thinking_levels: thinkCtl ? thinkCtl.get() : (m && Array.isArray(m.thinking_levels) ? m.thinking_levels : [])
      };
      var v = vision.get();
      var vd = video.get();
      if (v !== null) body.vision = v;
      if (vd !== null) body.video = vd;
      if (m && m.provider_id) {
        body.provider_id = m.provider_id;
        body.protocol = '';
        body.inherit_key = true;
      } else if (m) {
        body.provider_id = '';
        body.base_url = m.base_url || '';
        body.protocol = m.protocol || 'openai';
        body.key_source = keyCtl ? keyCtl.source() : (m.key_source || 'env');
        body.key_name = keyCtl ? keyCtl.name() : (m.key_name || '');
        if (keyCtl && keyCtl.touched()) body.key_value = keyCtl.value();
      }
      return body;
    }

    function openNewModel(presetProviderId) {
      state.detailMode = 'newmodel';
      state.modelSel = '';
      renderModelList();
      m3Show('detail');

      var box = $('#m-detail');
      box.innerHTML = '';
      detailHead(box, '添加模型', '选定供应商后只需填模型 id —— 地址与密钥继承自供应商');

      const form = el('div', 'd-form');
      let provSelEl, inherit, nameIn, idIn, urlIn, urlField, protoSel, protoField, keyField, rpmIn;
      const keyCtl = buildKeyControl(null);
      const ctxIn = buildCtxPicker(262144, CTX_PRESETS_IN, 262144);
      const ctxOut = buildCtxPicker(131072, CTX_PRESETS_OUT, 131072);
      const vision = buildCapSeg('vision', null);
      const video = buildCapSeg('video', null);
      render(h(Fragment, null,
        field('归属供应商', h('select', { ref: e => { provSelEl = e; },
          value: presetProviderId && findProvider(presetProviderId) ? presetProviderId : '' },
          h('option', { value: '' }, '＋ 新建供应商（在本表单填地址与密钥）'),
          state.providersCache.map(p => h('option', { key: p.id, value: p.id }, (p.name || p.id) + (p.disabled ? '（已停用）' : ''))))),
        h('div', { class: 'me-inherit hidden', ref: e => { inherit = e; } }),
        field('显示名称', h('input', { type: 'text', ref: e => { nameIn = e; }, placeholder: '界面显示的名称' })),
        field('模型 id', h('div', { class: 'key-row' },
          h('input', { type: 'text', ref: e => { idIn = e; }, placeholder: '如 gpt-4o / claude-sonnet-4' }),
          h('button', { type: 'button', class: 'btn ghost', onClick: discoverForNew }, '获取模型列表')), true),
        field('请求地址', h('input', { type: 'text', ref: e => { urlIn = e; }, placeholder: 'https://api.openai.com/v1' }),
          true, e => { urlField = e; }),
        field('兼容协议', protocolSelect(e => { protoSel = e; }), false, e => { protoField = e; }),
        field('密钥', controlHost(keyCtl.node), true, e => { keyField = e; }),
        modelLimits(ctxIn, ctxOut, vision, video, 0, e => { rpmIn = e; })), form);
      box.appendChild(form);

      var discPanel = el('div', 'disc-panel hidden');
      var discHead = el('div', 'disc-head');
      discHead.appendChild(el('div', 'disc-title', '上游可用模型'));
      var discCount = el('span', 'disc-count');
      discHead.appendChild(discCount);
      var discTools = el('div', 'disc-tools');
      var discFilter = mkInput('search', '', '筛选模型 id…');
      discTools.appendChild(discFilter);
      discTools.appendChild(button('收起', null, function () {
        discPanel.classList.add('hidden');
        discItems = []; discPick = {};
      }));
      discHead.appendChild(discTools);
      discPanel.appendChild(discHead);
      var discListEl = el('div', 'disc-list');
      discPanel.appendChild(discListEl);
      var discFoot = el('div', 'disc-foot');
      var discNote = el('span', 'note');
      var discAddBtn = button('添加选中', 'btn primary');
      discAddBtn.disabled = true;
      discFoot.appendChild(discNote);
      discFoot.appendChild(discAddBtn);
      discPanel.appendChild(discFoot);
      box.appendChild(discPanel);

      var discItems = [];
      var discPick = {};
      function discSync() {
        var n = Object.keys(discPick).length;
        discCount.textContent = discItems.length ? ('共 ' + discItems.length + ' 个' + (n ? '，已选 ' + n + ' 个' : '')) : '';
        discAddBtn.disabled = n === 0;
        discAddBtn.textContent = provSelEl.value ? ('批量添加选中（' + n + ' 个）') : '填入表单';
      }
      function discRender() {
        renderDiscovery(discListEl, discFilter.value, discItems, discPick, discSync);
      }
      discFilter.addEventListener('input', discRender);
      discAddBtn.addEventListener('click', function () {
        var ids = Object.keys(discPick);
        if (!ids.length) return;
        var pick = function (id) {
          return discItems.filter(function (m) { return m.id === id; })[0] || {};
        };
        var pid = provSelEl.value;
        if (!pid) {
          var id = ids[0], hit = pick(id);
          idIn.value = id;
          if (!nameIn.value.trim() && hit.name && hit.name !== id) nameIn.value = hit.name;
          setNote(note, true, '已填入模型 id：' + id + '，补好地址与密钥后点「保存」');
          discPanel.classList.add('hidden');
          return;
        }
        setNote(note, null, '正在添加 ' + ids.length + ' 个模型…');
        api('/api/models/save_batch', {
          method: 'POST',
          body: {
            provider_id: pid,
            ctx_in: ctxIn.value(),
            ctx_out: ctxOut.value(),
            models: ids.map(function (id) {
              var hit = pick(id);
              return { id: id, name: (hit.name && hit.name !== id) ? hit.name : '' };
            })
          }
        }).then(function (res) {
          if (!res.data.ok) { setNote(note, false, res.data.error || '批量添加失败'); return; }
          setNote(note, true, '已添加 ' + res.data.added + ' 个模型' +
            (res.data.skipped ? '，跳过已存在 ' + res.data.skipped + ' 个' : ''));
          discPanel.classList.add('hidden');
          discItems = []; discPick = {};
          refreshModelViews();
        });
      });

      function discoverForNew() {
        var ids = collectModelForm(null, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn);
        if (!ids.id) { setNote(note, false, '请先填写模型 id 再获取模型列表'); return; }
        var body = { provider_id: provSelEl.value };
        if (!body.provider_id) {
          body.protocol = protoSel.value;
          body.base_url = urlIn.value.trim();
          body.key_source = keyCtl.source();
          body.key_name = keyCtl.name();
          body.key_value = keyCtl.value();
          body.model = ids.id;
        }
        discPanel.classList.remove('hidden');
        setNote(discNote, null, '正在获取模型列表…');
        api('/api/models/discover', { method: 'POST', body: body }).then(function (res) {
          var d = res.data || {};
          if (!d.ok) {
            discItems = []; discPick = {};
            render(null, discListEl);
            discSync();
            setNote(discNote, false, '获取失败：' + (d.error || '未知错误'));
            return;
          }
          discItems = d.models || [];
          discPick = {};
          discFilter.value = '';
          discRender();
          setNote(discNote, true, '已获取 ' + discItems.length + ' 个模型' +
            (d.key_from_active ? '（密钥取自当前生效模型）' : ''));
        });
      }

      function syncProvider() {
        var pid = provSelEl.value;
        var p = pid ? findProvider(pid) : null;
        inherit.classList.toggle('hidden', !p);
        urlField.classList.toggle('hidden', !!p);
        protoField.classList.toggle('hidden', !!p);
        keyField.classList.toggle('hidden', !!p);
        if (!p) return;
        inherit.textContent = '继承自供应商「' + (p.name || p.id) + '」\n' +
          'Base URL：' + p.base_url + '\n' +
          'API Key：' + providerKeyLabel(p);
      }
      provSelEl.addEventListener('change', syncProvider);
      syncProvider();

      var acts = el('div', 'd-actions');
      var note = el('span', 'note');
      acts.appendChild(note);
      acts.appendChild(button('测试连接', 'btn ghost', function () {
        var body = collectModelForm(null, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn);
        if (!body.id) { setNote(note, false, '模型 id 不能为空'); return; }
        if (provSelEl.value) {
          body.provider_id = provSelEl.value;
          delete body.base_url; delete body.key_source; delete body.key_name;
        } else {
          body.provider_id = '';
          body.protocol = protoSel.value;
          body.base_url = urlIn.value.trim();
          body.key_source = keyCtl.source();
          body.key_name = keyCtl.name();
          body.key_value = keyCtl.value();
        }
        body.probe_context = true;
        setNote(note, null, '测试中…（可能要几十秒）');
        api('/api/models/test', { method: 'POST', body: body }).then(function (res) {
          var d = res.data || {};
          if (!d.ok) { setNote(note, false, '失败：' + (d.error || '未知错误')); return; }
          var got = Number((d.probe || {}).ctx_in) || 0;
          setNote(note, true, '连接成功' + (got > 0 ? ('；探测到上下文 ≈ ' + fmtCtx(got)) : ''));
          if (got > 0) ctxIn.set(got);
        });
      }));
      acts.appendChild(button('重置', 'btn ghost', function () { openNewModel(provSelEl.value || presetProviderId); }));
      var saveBtn = button('保存', 'btn primary', function () {
        var body = collectModelForm(null, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn);
        if (!body.id) { setNote(note, false, '模型 id 不能为空'); return; }
        if (provSelEl.value) {
          body.provider_id = provSelEl.value;
          body.protocol = '';
          body.inherit_key = true;
        } else {
          body.provider_id = '';
          body.base_url = urlIn.value.trim();
          body.protocol = protoSel.value;
          body.key_source = keyCtl.source();
          body.key_name = keyCtl.name();
          if (keyCtl.touched()) body.key_value = keyCtl.value();
        }
        saveBtn.disabled = true;
        setNote(note, null, '保存中…');
        api('/api/models/save', { method: 'POST', body: body }).then(function (res) {
          if (!res.data.ok) { setNote(note, false, res.data.error || '保存失败'); saveBtn.disabled = false; return; }
          showBanner('已保存模型「' + body.id + '」');
          state.detailMode = '';
          renderDetailEmpty();
          refreshModelViews();
          m3Show('models');
        });
      });
      acts.appendChild(saveBtn);
      box.appendChild(acts);
    }

    function providerPresetSelect(nameIn, urlIn, protoSel, keyCtl) {
      var presets = [
        ['DeepSeek', 'https://api.deepseek.com', 'DEEPSEEK_API_KEY'],
        ['OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY'],
        ['Google', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'],
        ['Kimi', 'https://api.moonshot.cn/v1', 'MOONSHOT_API_KEY'],
        ['GLM', 'https://open.bigmodel.cn/api/paas/v4', 'ZHIPUAI_API_KEY'],
        ['MiniMax', 'https://api.minimax.cn/v1', 'MINIMAX_API_KEY']
      ];
      var select = el('select');
      select.id = 'm-prov-preset';
      var custom = el('option', null, '自定义');
      custom.value = '';
      select.appendChild(custom);
      presets.forEach(function (item) {
        var option = el('option', null, item[0]);
        option.value = item[0];
        select.appendChild(option);
      });
      var draft = null;
      select.addEventListener('change', function () {
        if (!draft) draft = [nameIn.value, urlIn.value, keyCtl.name(), protoSel.value];
        var item = presets.find(function (entry) { return entry[0] === select.value; });
        var values = item || draft;
        nameIn.value = values[0];
        urlIn.value = values[1];
        protoSel.value = values[3] || 'openai';
        keyCtl.resetForProvider(values[2]);
        if (!item) draft = null;
      });
      return select;
    }

    function openProviderDetail(id) {
      var isNew = !id;
      var p = isNew ? null : findProvider(id);
      if (!isNew && !p) return;
      state.detailMode = 'provider';
      state.modelSel = '';
      renderModelList();
      m3Show('detail');

      var box = $('#m-detail');
      box.innerHTML = '';
      detailHead(box, isNew ? '新建供应商' : (p.name || p.id),
        isNew ? '选择预设可自动填写连接信息，也可自定义。切换预设会清空明文密钥。' : (p.base_url + (p.disabled ? ' · 已停用' : '')));

      const form = el('div', 'd-form');
      const keyCtl = buildKeyControl(p);
      let nameIn, urlIn, protoSel, preset;
      render(h(Fragment, null,
        isNew && field('供应商预设', h('span', { style: { display: 'contents' }, ref: e => { preset = e; } }), true),
        field('名称', h('input', { type: 'text', value: p?.name || '', placeholder: '如 上海模型实验室 / SiliconFlow',
          ref: e => { nameIn = e; } })),
        field('兼容协议', protocolSelect(e => { protoSel = e; }, p?.protocol)),
        field('Base URL', h('input', { type: 'text', value: p?.base_url || '', placeholder: 'https://api.example.com/v1',
          ref: e => { urlIn = e; } }), true),
        field('密钥', controlHost(keyCtl.node), true)), form);
      if (isNew) preset.appendChild(providerPresetSelect(nameIn, urlIn, protoSel, keyCtl));
      box.appendChild(form);

      var discPanel = null, discItems = [], discPick = {};
      if (!isNew) {
        discPanel = el('div', 'disc-panel hidden');
        var discHead = el('div', 'disc-head');
        discHead.appendChild(el('div', 'disc-title', '上游可用模型'));
        var discCount = el('span', 'disc-count');
        discHead.appendChild(discCount);
        var discTools = el('div', 'disc-tools');
        var discFilter = mkInput('search', '', '筛选模型 id…');
        discTools.appendChild(discFilter);
        discTools.appendChild(button('收起', null, function () {
          discPanel.classList.add('hidden'); discItems = []; discPick = {};
        }));
        discHead.appendChild(discTools);
        discPanel.appendChild(discHead);
        var discListEl = el('div', 'disc-list');
        discPanel.appendChild(discListEl);
        var discFoot = el('div', 'disc-foot');
        var discNote = el('span', 'note');
        var discAddBtn = button('批量添加选中', 'btn primary');
        discAddBtn.disabled = true;
        discFoot.appendChild(discNote);
        discFoot.appendChild(discAddBtn);
        discPanel.appendChild(discFoot);
        box.appendChild(discPanel);

        var sync = function () {
          var n = Object.keys(discPick).length;
          discCount.textContent = discItems.length ? ('共 ' + discItems.length + ' 个' + (n ? '，已选 ' + n + ' 个' : '')) : '';
          discAddBtn.disabled = n === 0;
          discAddBtn.textContent = n ? ('批量添加选中（' + n + ' 个）') : '批量添加选中';
        };
        function renderDisc() {
          renderDiscovery(discListEl, discFilter.value, discItems, discPick, sync);
        }
        discFilter.addEventListener('input', renderDisc);
        discAddBtn.addEventListener('click', function () {
          var ids = Object.keys(discPick);
          if (!ids.length) return;
          var pick = function (id) { return discItems.filter(function (m) { return m.id === id; })[0] || {}; };
          setNote(discNote, null, '正在添加 ' + ids.length + ' 个模型…');
          api('/api/models/save_batch', {
            method: 'POST',
            body: {
              provider_id: p.id,
              ctx_in: 262144,
              ctx_out: 131072,
              models: ids.map(function (id) {
                var hit = pick(id);
                return { id: id, name: (hit.name && hit.name !== id) ? hit.name : '' };
              })
            }
          }).then(function (res) {
            if (!res.data.ok) { setNote(discNote, false, res.data.error || '批量添加失败'); return; }
            discPanel.classList.add('hidden');
            discItems = []; discPick = {};
            showBanner('已添加 ' + res.data.added + ' 个模型（共用该供应商的地址与密钥）' +
              (res.data.skipped ? '，跳过已存在 ' + res.data.skipped + ' 个' : ''));
            refreshModelViews();
          });
        });
        var fetchUpstream = function () {
          discPanel.classList.remove('hidden');
          setNote(discNote, null, '正在获取模型列表…');
          api('/api/models/discover', { method: 'POST', body: { provider_id: p.id } }).then(function (res) {
            var d = res.data || {};
            if (!d.ok) {
              discItems = []; discPick = {};
              render(null, discListEl);
              sync();
              setNote(discNote, false, '获取失败：' + (d.error || '未知错误'));
              return;
            }
            discItems = d.models || [];
            discPick = {};
            discFilter.value = '';
            renderDisc();
            setNote(discNote, true, '已获取 ' + discItems.length + ' 个模型' +
              (d.key_from_active ? '（密钥取自当前生效模型）' : ''));
          });
        };
        var acts2 = el('div', 'd-actions');
        acts2.appendChild(button('获取模型列表', 'btn ghost', fetchUpstream));
        acts2.appendChild(button('＋ 添加模型到此供应商', 'btn ghost', function () {
          openNewModel(p.id);
        }));
        box.appendChild(acts2);
      }

      var acts = el('div', 'd-actions');
      var note = el('span', 'note');
      acts.appendChild(note);
      acts.appendChild(button('测试连接', 'btn ghost', function () {
        if (isNew) { setNote(note, false, '先保存供应商再测试'); return; }
        setNote(note, null, '测试中…');
        api('/api/models/discover', { method: 'POST', body: { provider_id: p.id } }).then(function (res) {
          var d = res.data || {};
          if (d.ok) setNote(note, true, '连接正常，上游 ' + (d.count || 0) + ' 个模型可用');
          else setNote(note, false, '失败：' + (d.error || '未知错误'));
        });
      }));
      if (!isNew) {
        var delBtn = button('删除供应商', 'btn danger-ghost', function () {
          var n = modelsOfProvider(p.id).length;
          if (n && !confirm('其下 ' + n + ' 个模型不会被删除，连接信息会保留到各自条目上。\n\n确认删除供应商「' + (p.name || p.id) + '」？')) return;
          var confirmBtn = button('确认删除', 'btn confirming', function () {
            confirmBtn.disabled = true;
            api('/api/providers/delete', { method: 'POST', body: { provider: p.id } }).then(function (res) {
              if (!res.data.ok) {
                confirmBtn.disabled = false;
                setNote(note, false, res.data.error || '删除失败');
                return;
              }
              showBanner('已删除供应商「' + (p.name || p.id) + '」');
              state.provSel = ALL;
              state.detailMode = '';
              renderDetailEmpty();
              refreshModelViews();
              m3Show('prov');
            });
          });
          var cancelBtn = button('取消', 'btn ghost', function () {
            acts.replaceChild(delBtn, confirmBtn);
            acts.removeChild(cancelBtn);
          });
          acts.replaceChild(confirmBtn, delBtn);
          acts.appendChild(cancelBtn);
        });
        acts.appendChild(delBtn);
      }
      var saveBtn = button('保存供应商', 'btn primary', function () {
        var name = nameIn.value.trim();
        var url = urlIn.value.trim();
        if (!name) { setNote(note, false, '名称不能为空'); return; }
        if (!url) { setNote(note, false, 'Base URL 不能为空'); return; }
        var body = {
          id: isNew ? newProviderId(name) : p.id,
          name: name,
          base_url: url,
          protocol: protoSel.value,
          key_source: keyCtl.source(),
          key_name: keyCtl.name(),
          key_value: keyCtl.value(),
          key_touched: keyCtl.touched(),
          disabled: !!(p && p.disabled)
        };
        saveBtn.disabled = true;
        setNote(note, null, '保存中…');
        api('/api/providers/save', { method: 'POST', body: body }).then(function (res) {
          if (!res.data.ok) { setNote(note, false, res.data.error || '保存失败'); saveBtn.disabled = false; return; }
          showBanner(res.data.hot ? '已保存，当前生效模型已改用新配置' : '已保存供应商「' + name + '」');
          state.provSel = body.id;
          refreshModelViews();
          openProviderDetail(body.id);
        });
      });
      acts.appendChild(saveBtn);
      box.appendChild(acts);
    }

    function newProviderId(name) {
      var slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!slug) slug = 'provider';
      var id = 'p-' + slug;
      for (var n = 2; findProvider(id); n++) id = 'p-' + slug + '-' + n;
      return id;
    }

    function bind() {
      $('#m-prov-new')?.addEventListener('click', function () { openProviderDetail(null); });
      $('#m-add')?.addEventListener('click', function () {
        var preset = (state.provSel && state.provSel !== ALL) ? state.provSel : '';
        openNewModel(preset);
      });
      $('#m-batch')?.addEventListener('click', function () { setBatchMode(!state.batchMode); });
      $('#m-batch-all')?.addEventListener('change', function () {
        var on = this.checked;
        state.lastListIds.forEach(function (id) { if (on) state.batchSel[id] = true; else delete state.batchSel[id]; });
        renderModelList();
        batchSyncBar();
      });
      $('#m-batch-ctx')?.addEventListener('click', function () { toggleBatchPanel('ctx'); });
      $('#m-batch-rpm')?.addEventListener('click', function () { toggleBatchPanel('rpm'); });
      $('#m-batch-cap')?.addEventListener('click', function () { toggleBatchPanel('cap'); });
      $('#m-batch-del')?.addEventListener('click', function () { toggleBatchPanel('del'); });
      $('#m-back-prov')?.addEventListener('click', function () { m3Show('prov'); });
      $('#m-prov-filter')?.addEventListener('input', function () { state.provNameFilter = this.value; renderProvSide(); });
      $('#m-model-filter')?.addEventListener('input', function () { state.modelNameFilter = this.value; renderModelList(); });
      $('#m-disc')?.addEventListener('click', function () {
        if (state.provSel && state.provSel !== ALL && findProvider(state.provSel)) openProviderDetail(state.provSel);
      });
      $('#nav-models')?.addEventListener('click', function () {
        CFGApp.navigate('models');
        loadModelViews();
      });
    }

    return {
      ALL,
      state,
      m3Show,
      buildCtxPicker,
      buildCapSeg,
      buildCapSeg4,
      loadLibrary,
      loadModelViews,
      refreshModelViews,
      renderProvSide,
      renderModelList,
      toggleBatchPanel,
      setBatchMode,
      openModelDetail,
      openNewModel,
      openProviderDetail,
      bind,
      patchState(patch) { Object.assign(state, patch || {}); }
    };
  }

  root.CFGModels = { ALL, create };
})(globalThis);
