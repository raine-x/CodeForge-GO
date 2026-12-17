// 输入区交互：权限控制弹层 / 模型选择弹层 / 发送按钮两态
// 权限：只读 / 请求 / 自主；点击空白处关闭弹层
(function () {
  // ---------- 工具 ----------
  function $(sel) { return document.querySelector(sel); }
  const { h, render, Component } = window.preact;
  let workbench = null;

  // hideWithAnim 统一退场：先播 .leaving 动画（约 .1s），结束后再真正 hidden。
  // 动画被 prefers-reduced-motion 关闭时 animationend 不触发，兜底 setTimeout 照常隐藏；
  // 退场途中被重新打开（leaving 被移除）时，pending 的定时器/事件落地即中止，不误藏。
  function hideWithAnim(el, done) {
    if (!el || el.classList.contains('hidden')) { if (done) done(); return; }
    var timer = el._hideTimer;
    if (timer) { clearTimeout(timer); el._hideTimer = null; }
    el.classList.add('leaving');
    var finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      el._hideTimer = null;
      if (!el.classList.contains('leaving')) { if (done) done(); return; } // 已重新打开，中止
      el.classList.remove('leaving');
      el.classList.add('hidden');
      if (done) done();
    }
    el._hideTimer = setTimeout(finish, 160); // 兜底：动画事件缺失/被禁时也保证隐藏
    el.addEventListener('animationend', function onEnd(e) {
      if (e.target !== el || e.animationName !== 'uiPopOut' && e.animationName !== 'uiFadeOut') return;
      el.removeEventListener('animationend', onEnd);
      if (el._hideTimer) { clearTimeout(el._hideTimer); }
      finish();
    });
  }

  // 关闭指定弹层外的所有弹层
  function closeAllPops(except) {
    document.querySelectorAll('.popup').forEach(function (p) {
      if (p !== except) hideWithAnim(p);
    });
    if (except !== modelPop) cancelSliderDrag();
  }

  // 点击空白处关闭全部弹层
  document.addEventListener('mousedown', function (e) {
    if (!e.target.closest('.pop-anchor')) closeAllPops(null);
  });

  // ---------- 权限控制（动态）----------
  // 状态的唯一权威在服务端（/api/perm）：每次展开弹层都实时拉取，
  // 切换时 POST 后按服务端返回值渲染，本地不缓存最终状态。
  const permBtn = $('#perm-btn');
  const permPop = $('#perm-pop');
  const permLabel = permBtn.querySelector('.perm-label');
  let perm = 'ask';
  const permNames = { readonly: '只读', ask: '请求', accept_edits: '编辑自动', auto: '自主' };

  function renderPerm(animate) {
    if (!animate) {
      permLabel.textContent = permNames[perm] || perm;
    } else {
      // 切换动画：旧状态淡出 → 新状态淡入
      permLabel.classList.remove('switch-in');
      permLabel.classList.add('switch-out');
      setTimeout(function () {
        permLabel.textContent = permNames[perm] || perm;
        permLabel.classList.remove('switch-out');
        void permLabel.offsetWidth; // 重启动画
        permLabel.classList.add('switch-in');
      }, 180);
    }
    permBtn.classList.toggle('perm-auto', perm === 'auto'); // 自主模式红字
    permBtn.title = '权限控制：' + (permNames[perm] || perm);
    permPop.querySelectorAll('.pop-opt').forEach(function (b) {
      b.classList.toggle('selected', b.dataset.perm === perm);
    });
  }

  // 每次展开都向服务端实时查询当前权限状态
  async function refreshPerm() {
    try {
      const res = await fetch('/api/perm');
      if (res.ok) {
        const d = await res.json();
        const m = (d.mode || 'ask').trim();
        if (m !== perm) { perm = m; renderPerm(false); }
        else renderPerm(false);
      }
    } catch (_) { /* 拉取失败保持本地展示 */ }
  }

  permBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    const willOpen = permPop.classList.contains('hidden') && !permPop.classList.contains('leaving');
    closeAllPops(willOpen ? permPop : null);
    if (willOpen) {
      permPop.classList.remove('leaving', 'hidden');
      refreshPerm();
    } else {
      hideWithAnim(permPop);
    }
  });
  // 页面加载即同步服务端真实权限状态，避免「点击才拉取」导致按钮状态跳变
  refreshPerm();
  permPop.querySelectorAll('.pop-opt').forEach(function (b) {
    b.addEventListener('click', function () {
      const target = b.dataset.perm;
      hideWithAnim(permPop); // 选中即收起（带退场动画）
      if (target === perm) return;
      fetch('/api/perm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: target })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.ok) {
          perm = d.mode || target;
          renderPerm(true); // 带切换动画
        } else {
          alert('切换权限失败：' + (d.error || '未知错误'));
          refreshPerm(); // 失败时回查真实状态
        }
      }).catch(function () { refreshPerm(); });
    });
  });
  renderPerm(false);
  // 供发送消息等外部时机实时校验权限状态
  window.CodeForgePerm = { refresh: refreshPerm };

  // ---------- 思考强度配色 ----------
  // 强度色带：低档蓝、高档粉紫（随强度升温）。
  function intensityColor(ratio) {
    const hue = 207 + ratio * (330 - 207);
    return 'hsl(' + hue.toFixed(0) + ' 85% 60%)';
  }
  // 填充渐变：左端深、右端（滑块处）亮，像视频里发热的一端
  function fillGradient(ratio) {
    const c = intensityColor(ratio);
    return 'linear-gradient(90deg, hsl(207 88% 58%), ' + c + ')';
  }

  // ---------- 模型选择 ----------
  let model = '';          // 当前配置的模型（由 /api/config 拉取）
  let modelName = '';      // 模型显示名（后端 display_name 参数，缺省用 id）
  let modelInLib = true;   // 生效模型是否仍在模型库中（库被删空 → 界面提示重新配置）
  let defaultThinkingSpec = { mode: 'none' }; // 全局默认模型的思考规格
  let thinkingSpec = null; // 当前会话实际使用的思考规格（steps/range/none）
  let thinkingVal = '';    // 当前思考参数原值（枚举或 budget 数字）
  let modelsLoaded = false;
  let modelChoices = [];   // 模型库快照（/api/models/list 脱敏列表）：对话框弹层据此列出全部可选模型
  let pinnedModels = [];   // 固定在快切区的常用模型 ID 列表
  let sessionID = '';      // 当前视图会话 ID（由会话切换/创建逻辑维护，提前声明避免初始化 TDZ）
  let sessionModelId = ''; // 当前会话绑定的独立模型 ID（空 = 跟随全局默认）
  let sessionModelName = '';
  let modelSwitchScope = 'session'; // session（仅本会话） | global（全局默认）
  const sessionState = window.createSessions();
  const { lastSeqBySession, streams, runningSessions } = sessionState; // 每个会话已接收到的最新 event_seq（重连补放用）

  const modelBtn = $('#model-btn');
  const modelPop = $('#model-pop');
  const modelList = $('#model-list');
  const levelList = $('#level-list');

  // 思考档位按协议记忆（steps / range 各存一份）：刷新页面、重启、切模型后自动恢复。
  // 旧值在新规格里不合法（例如从 OpenAI 换成 Anthropic）时回落到规格默认档。
  function thinkingStorageKey(spec) { return 'cf_thinking_' + ((spec && spec.mode) || 'none'); }
  function pickThinking(spec) {
    if (!spec || spec.mode === 'none') return '';
    let saved = '';
    try { saved = localStorage.getItem(thinkingStorageKey(spec)) || ''; } catch (_) { saved = ''; }
    if (spec.mode === 'steps') {
      const ok = (spec.steps || []).some(function (st) { return st.value === saved; });
      return ok ? saved : (spec.default || '');
    }
    if (saved === 'none') return 'none';
    if (/^\d+$/.test(saved)) {
      const n = Number(saved);
      if (n <= 0) return 'none';
      if (n >= (spec.min || 0) && n <= (spec.max || 0)) return saved;
    }
    return spec.default || '';
  }
  function saveThinking() {
    if (!thinkingSpec || thinkingSpec.mode === 'none') return;
    try {
      const key = thinkingStorageKey(thinkingSpec);
      if (thinkingVal) localStorage.setItem(key, thinkingVal);
      else if (thinkingSpec.mode === 'steps') localStorage.removeItem(key);
    } catch (_) { /* 隐私模式等：忽略 */ }
  }

  function refreshThinkingSpec() {
    const boundModel = sessionID && sessionModelId && modelChoices.find(choice => choice.id === sessionModelId);
    const spec = boundModel?.thinking || defaultThinkingSpec;
    if (spec === thinkingSpec) return;
    thinkingSpec = spec;
    thinkingVal = pickThinking(thinkingSpec);
    buildSlider();
  }

  // 拉取模型库快照：失败时保留上一次结果，不打断当前生效配置的加载。
  // 新增 / 删除 / 切换模型后由调用方置 modelsLoaded=false 再走 loadModels 刷新。
  async function fetchModelChoices() {
    try {
      const res = await fetch('/api/models/list');
      if (res.ok) {
        const d = await res.json();
        modelChoices = d.models || [];
        pinnedModels = Array.isArray(d.pinned) ? d.pinned : [];
      }
    } catch (_) { /* 服务不可达：保留旧快照 */ }
  }

  function applyConfigModel(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.model != null) model = String(cfg.model).trim();
    if (cfg.display_name != null || cfg.model_display_name != null) {
      modelName = String(cfg.display_name || cfg.model_display_name || '').trim();
    }
    if (cfg.model_in_library != null) modelInLib = cfg.model_in_library !== false;
    if (cfg.thinking) defaultThinkingSpec = cfg.thinking;
  }

  // 从后端拉取配置：模型 + 模型库 + 思考分级规格（首次展开时执行一次）
  async function loadModels() {
    if (modelsLoaded) return;
    modelsLoaded = true;
    try {
      const res = await fetch('/api/config');
      if (res.ok) {
        applyConfigModel(await res.json());
      }
    } catch (_) { /* 拉取失败按无模型处理 */ }
    await fetchModelChoices();
    refreshThinkingSpec();
    renderModelBtn();
    renderModelPop();
    syncActionWorkTime();
  }

  function capitalizeFirst(s) {
    if (!s) return '';
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // 思考档位显示名：枚举档取服务端下发的 label（None/Minimal/Low/Medium/High/Xhigh/Max），
  // 缺 label 时退回「首字母大写原值」；range 模式显示 token 数，0 档显示「关闭」。
  //
  // ⚠️ steps 模式下 **none 显示为「None」而不是「关闭」**：none 是官方枚举里的真实一档
  // （不下发才是关闭），中文化会让它和「真的不发参数」混为一谈。
  function thinkingLabel() {
    if (!thinkingSpec) return '';
    if (thinkingSpec.mode === 'steps') {
      const hit = (thinkingSpec.steps || []).find(function (s) { return s.value === thinkingVal; });
      if (hit) {
        const label = hit.label || capitalizeFirst(hit.value);
        return label === 'Disable' ? '关闭思考' : label;
      }
      if (thinkingVal === 'disable') return '关闭思考';
      return thinkingVal ? capitalizeFirst(thinkingVal) : '';
    }
    if (thinkingSpec.mode === 'range') {
      if (!thinkingVal || thinkingVal === 'none' || thinkingVal === '0') return '关闭';
      return thinkingVal + ' tokens';
    }
    return '';
  }

  function renderModelBtn() {
    const effId = (sessionID && sessionModelId) ? sessionModelId : model;
    const effName = (sessionID && sessionModelId) ? (sessionModelName || sessionModelId) : (modelName || model);
    const hasSessionOverride = !!(sessionID && sessionModelId);
    // 未配置模型、或生效模型已被从模型库删除（库空）：统一显示提示，不展示思考档位
    if (!effId || (!hasSessionOverride && !modelInLib)) {
      modelBtn.classList.add('no-model');
      modelBtn.classList.remove('session-bound');
      $('#model-level').textContent = '';
      $('#model-name').textContent = '请先配置模型';
      $('#model-name').title = '模型库为空，请在 设置 → 模型 中添加';
      return;
    }
    modelBtn.classList.remove('no-model');
    modelBtn.classList.toggle('session-bound', hasSessionOverride);
    $('#model-level').textContent = thinkingLabel();
    $('#model-name').textContent = effName; // 优先显示显示名，缺省回退模型 id
    $('#model-name').title = hasSessionOverride
      ? (effId + '（本会话独立模型，不影响全局默认与其他会话）')
      : effId;
  }
// 模型弹层：**两段式** —— 供应商单独拎一段在最上、点击可切换；
  // 下方只列出当前供应商下的模型。选模型时会把 filter 同步到该模型的供应商，
  // 上下两段始终一致 —— 用户看到的「供应商 ↓ 模型」是一体的两段，不是耦合的一团。
  //
  // 早先一弹层列所有模型的写法有两个问题：
  //   ① 模型库多了就一长串，找特定供应商的模型得肉眼过滤；
  //   ② 选模型隐式带上了供应商，看起来像「模型和供应商被一起选中」，但实际上
  //      两者并不真的耦合 ——「供应商」这一维度被埋没了。
  let modelProvFilter = '';   // 用户在弹层里挑的供应商过滤；'' = 跟随当前生效模型
  let provListOpen = false;   // 供应商列表是否展开

  function renderModelPop() {
    const effectiveScope = sessionID ? modelSwitchScope : 'global';
    const currentTargetId = (effectiveScope === 'session' && sessionModelId) ? sessionModelId : model;
    const activeInLib = !!currentTargetId && (!!sessionModelId || modelInLib);
    const activeEntry = activeInLib ? modelChoices.find(function (m) { return m.id === currentTargetId; }) : null;
    const activeProvId = activeEntry ? activeEntry.provider_id : '';

    const providers = new Map();
    const byId = new Map();
    for (const m of modelChoices) {
      byId.set(m.id, m);
      const id = m.provider_id || '';
      providers.set(id, m.provider_name || id || '全部模型');
    }
    const curProvId = modelProvFilter === null ? '' : modelProvFilter || activeProvId || modelChoices[0]?.provider_id || '';
    const filtered = modelChoices.filter(m => !curProvId || m.provider_id === curProvId);
    const pinned = pinnedModels.map(id => byId.get(id)).filter(Boolean);
    const select = m => {
      if (effectiveScope === 'session' && sessionID) switchSessionModel(m.id);
      else switchActiveModel(m.id);
    };
    function option(cls, text, action, attrs) {
      return h('button', { type: 'button', class: cls, onClick: action, ...attrs }, text);
    }
    function local(action) {
      return e => { e.stopPropagation(); action(); renderModelPop(); };
    }
    const scopes = [
      ['session', '仅本会话', '只切换当前对话使用的模型，不影响全局默认与后台会话'],
      ['global', '全局默认', '修改新会话与未绑定会话的默认模型']
    ];
    const tip = !modelChoices.length ? '模型库为空，请在 设置 → 模型 → 添加模型 中添加' :
      !filtered.length ? '该供应商下还没有模型：点上方「供应商」换一个，或去 设置 → 模型 添加' :
      activeInLib ? '' : model ? '当前模型已不在模型库中，请重新选择' : '请选择模型';
    render(h(preact.Fragment, null,
      !!sessionID && !!modelChoices.length && h('div', { class: 'pop-scope-bar' },
        scopes.map(([scope, label, title]) => option('pop-scope-btn' + (scope === effectiveScope ? ' active' : ''),
          label, local(() => { modelSwitchScope = scope; }), { key: scope, title }))),
      !!pinned.length && h('div', { class: 'pop-pinned-bar' },
        h('div', { class: 'pop-pinned-label' }, '常用模型'),
        pinned.map(m => option('pop-pin-chip' + (currentTargetId === m.id ? ' selected' : ''),
          m.name || m.id, () => select(m), { key: m.id, title: (m.name || m.id) + '（' + m.id + '）' }))),
      !!providers.size && option('pop-prov-row', [
        h('span', { class: 'pop-prov-label' }, '供应商'),
        h('span', { class: 'pop-prov-name' }, providers.get(curProvId) || '未选择'),
        h('span', { class: 'pop-prov-arrow' }, provListOpen ? '▴' : '▾')
      ], local(() => { provListOpen = !provListOpen; }), { 'aria-expanded': String(provListOpen) }),
      provListOpen && h('div', { class: 'pop-prov-list' }, Array.from(providers, ([id, name]) =>
        option('pop-prov-item' + (id === curProvId ? ' selected' : ''), name,
          local(() => { modelProvFilter = id || null; provListOpen = false; }), { key: id }))),
      filtered.map((m, i) => {
        const active = activeInLib && m.id === currentTargetId;
        const isPinned = pinnedModels.includes(m.id);
        const caps = [m.vision ? '视觉' : '', m.ctx_in ? fmtTokens(m.ctx_in) + ' ctx' : ''].filter(Boolean);
        const title = (m.provider_name ? m.provider_name + ' ↓ ' : '') + (m.name || m.id) + '（' + m.id + '）';
        return h('div', { key: m.id, class: 'pop-opt-row' },
          option('pop-opt' + (active ? ' selected' : ''), [
            m.provider_name && m.provider_name !== filtered[i - 1]?.provider_name &&
              h('span', { class: 'pop-opt-prov' }, m.provider_name),
            h('span', { class: 'pop-opt-name' }, m.name || m.id),
            !!caps.length && h('span', { class: 'wb-model-cap' }, caps.join(' · '))
          ], active ? null : () => select(m), { 'data-model': m.id, title }),
          option('pop-pin-toggle' + (isPinned ? ' pinned' : ''), isPinned ? '已固定' : '固定',
            e => { e.stopPropagation(); togglePinnedModel(m.id); },
            { title: isPinned ? '从常用快捷区取消固定' : '固定到常用快捷区' }));
      }),
      !!sessionID && !!sessionModelId && option('pop-reset-session',
        '恢复跟随全局默认（' + (modelName || model || '默认') + '）', () => switchSessionModel('')),
      tip && h('div', { class: 'pop-tip' }, tip)), modelList);
    syncLevelUI(); // 同步思考强度滑条
  }

  // 会话级快速切模：只修改当前会话的模型绑定，不改全局默认、不影响其他会话。
  function switchSessionModel(id) {
    if (switchingModel || !sessionID) return;
    switchingModel = true;
    api('/api/sessions/model', {
      method: 'POST',
      body: { session_id: sessionID, model_id: id }
    }).then(function (r) {
      const d = r.data || {};
      if (!r.ok || !d.ok) {
        showBanner(d.error || '切换会话模型失败', 'error');
        return;
      }
      sessionModelId = (d.model_id || '').trim();
      sessionModelName = (d.display_name || sessionModelId || '').trim();
      refreshThinkingSpec();
      if (d.context) renderCtxUsage(d.context);
      renderModelBtn();
      renderModelPop();
      hideWithAnim(modelPop);
      showBanner(sessionModelId
        ? ('当前会话已切换为 ' + (sessionModelName || sessionModelId))
        : '当前会话已恢复跟随全局默认模型', 'info');
    }).then(function () { switchingModel = false; });
  }

  function togglePinnedModel(id) {
    const next = pinnedModels.slice();
    const idx = next.indexOf(id);
    if (idx >= 0) next.splice(idx, 1);
    else next.push(id);
    api('/api/models/pinned', {
      method: 'POST',
      body: { models: next }
    }).then(function (r) {
      const d = r.data || {};
      if (r.ok && d.ok && Array.isArray(d.pinned)) {
        pinnedModels = d.pinned;
        renderModelPop();
      }
    });
  }

  // 切换生效模型：服务端热切换后回填配置（含思考分级与显示名），刷新弹层/按钮/设置页。
  let switchingModel = false;
  function switchActiveModel(id) {
    if (switchingModel || !id || id === model) return;
    switchingModel = true;
    // 选模型时把供应商过滤切到该模型的供应商 —— 这样弹层顶段的「供应商」
    // 跟实际生效的模型始终是同一家，不会出现「上面 A、下面选了 B」的不一致。
    const m = (modelChoices || []).find(function (x) { return x.id === id; });
    if (m && m.provider_id) {
      modelProvFilter = m.provider_id;
      provListOpen = false;
    }
    fetch('/api/models/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id, session_id: sessionID })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) {
        // 上下文护栏命中（context_overflow）：用顶部横幅阻断并给出引导，
        // 不弹浏览器 alert —— 横幅可复用、且不阻塞页面。
        if (d.code === 'context_overflow') {
          showBanner(d.error || '当前会话上下文已超过该模型的窗口，无法切换', 'error');
          return;
        }
        showBanner('切换模型失败：' + (d.error || '未知错误'), 'error');
        return;
      }
      const cfg = d.config || {};
      model = (cfg.model || id).trim();
      modelName = (cfg.display_name || cfg.model_display_name || '').trim();
      modelInLib = cfg.model_in_library !== false;
      defaultThinkingSpec = cfg.thinking || { mode: 'none' };
      refreshThinkingSpec();
      modelsLoaded = false; // 强制重拉，保证弹层选中态与思考分级是服务端的最新值
      loadModels();
      const mEl = document.getElementById('settings-model');
      if (mEl) { mEl.textContent = modelName || model || '--'; mEl.title = model || ''; }
      // 设置页开着时同步模型页列表里的「当前」徽标（对话框弹层切换也会走到这里）。
      // 必须用 loadModelViews：activeModelId 是模型页的变量，只由 loadLibrary 写。
      // 对话框弹层切模型不经模型页，不重新取数的话徽标会停在上一个模型上。
      if (!settingsOverlay.classList.contains('hidden')) loadModelViews();
      showBanner('已切换到 ' + (modelName || model), 'info');
    }).catch(function (e) {
      showBanner('切换模型失败：' + e, 'error');
    }).then(function () { switchingModel = false; });
  }

  // ---------- 思考强度滑条（按上游分级动态构建） ----------
  let cancelSliderDrag = function () {};

  function buildSteppedSlider(spec) {
    const steps = (spec.steps || []).slice();
    if (!steps.some(step => step.value === thinkingVal)) steps.unshift({ value: thinkingVal });
    const lastIndex = steps.length - 1;
    const labels = steps.map(step => step.label || capitalizeFirst(step.value) || '未指定');
    const position = i => ({ left: (lastIndex ? i / lastIndex * 100 : 0) + '%' });
    render(h('div', { class: 'wb-effort' },
      h('div', { class: 'wb-effort-heading' }, h('span', { id: 'wb-effort-title' }, '思考强度'),
        h('span', { class: 'wb-effort-value', 'aria-hidden': 'true' })),
      h('div', { id: 'wb-effort', class: 'wb-effort-track', role: 'slider', 'aria-labelledby': 'wb-effort-title',
        'aria-valuemin': 0, 'aria-valuemax': lastIndex, 'aria-disabled': String(!lastIndex), tabIndex: lastIndex ? 0 : -1 },
        h('div', { class: 'wb-effort-bar', 'aria-hidden': 'true' },
          h('div', { class: 'wb-effort-fill' }),
          h('div', { class: 'wb-effort-dots' }, labels.map((_, i) => h('span', { style: position(i) }))),
          h('div', { class: 'wb-effort-travel' }, h('span', { class: 'wb-effort-thumb' })))),
      h('div', { class: 'wb-effort-stops' + (steps.length >= 7 ? ' dense' : '') },
        labels.map((label, i) => h('button', { type: 'button', style: position(i), onClick: () => commit(i) }, label)))), levelList);
    const track = levelList.querySelector('#wb-effort');
    const dots = levelList.querySelector('.wb-effort-dots');
    const buttons = levelList.querySelectorAll('.wb-effort-stops button');
    const readout = levelList.querySelector('.wb-effort-value');
    let pointerId = null;
    let activeIndex = 0;

    function paint(index, ratio) {
      activeIndex = index;
      const color = intensityColor(ratio);
      track.style.setProperty('--effort-ratio', ratio);
      track.style.setProperty('--effort-color', color);
      // 思考强度越高，流光气泡跑得越快：最低档 3.6s 一圈，满档 1.2s 一圈。
      track.style.setProperty('--effort-dur', (3.6 - ratio * 2.4).toFixed(2) + 's');
      track.classList.toggle('at-start', ratio === 0);
      // 满档特效跟**档位状态**走，而不是只在「刚刚拖到 Max」的那一下：
      // 否则刷新页面 / 重新打开菜单就没有特效了，看着像没生效。
      track.classList.toggle('effort-max', lastIndex > 0 && index === lastIndex);
      track.setAttribute('aria-valuenow', index);
      track.setAttribute('aria-valuetext', labels[index]);
      readout.textContent = labels[index];
      buttons.forEach(function (button, i) { button.setAttribute('aria-pressed', String(i === index)); });
    }

    syncLevelUI = function () {
      if (pointerId !== null) return;
      const index = Math.max(0, steps.findIndex(step => step.value === thinkingVal));
      paint(index, lastIndex ? index / lastIndex : 0);
    };

    function releasePointer() {
      const id = pointerId;
      pointerId = null;
      track.classList.remove('dragging');
      if (id !== null && track.hasPointerCapture(id)) {
        try { track.releasePointerCapture(id); } catch (_) { /* 指针已释放 */ }
      }
    }

    cancelSliderDrag = function () {
      if (pointerId === null) return;
      releasePointer();
      syncLevelUI();
    };

    function commit(index) {
      releasePointer();
      thinkingVal = steps[index].value;
      saveThinking();
      syncLevelUI();
      renderModelBtn();
    }

    // 指针位置 → 轨道比例。取刻度点容器（inset 0 15px）而不是轨道本身：
    // 两端各留 15px 余量，小球不贴边。
    function pointerRatio(clientX) {
      const travel = dots.getBoundingClientRect();
      return Math.max(0, Math.min(1, (clientX - travel.left) / Math.max(1, travel.width)));
    }

    function paintAt(clientX) {
      const ratio = pointerRatio(clientX);
      paint(Math.round(ratio * lastIndex), ratio);
    }

    // 拖动监听挂在 document 上，不挂在滑条上：
    //   · 指针捕获可能失败（弹层重建、合成事件），绑在滑条上就收不到后续事件；
    //   · 指针移出滑条再移回来时，绑在滑条上会「断一截」。
    // document 级监听无论指针在哪都收得到；滑条被指针捕获时事件被重定向到滑条，
    // 照样冒泡到 document，两条路径不会重复触发（这里只有 document 一条）。
    function onDocMove(event) {
      if (pointerId === null || event.pointerId !== pointerId) return;
      paintAt(event.clientX);
    }
    function onDocUp(event) {
      if (pointerId === null || event.pointerId !== pointerId) return;
      const ratio = pointerRatio(event.clientX);
      commit(Math.round(ratio * lastIndex));
    }
    function onDocCancel(event) {
      if (pointerId === null || event.pointerId !== pointerId) return;
      cancelSliderDrag();
    }
    document.addEventListener('pointermove', onDocMove);
    document.addEventListener('pointerup', onDocUp);
    document.addEventListener('pointercancel', onDocCancel);
    detachEffortDrag = function () {
      document.removeEventListener('pointermove', onDocMove);
      document.removeEventListener('pointerup', onDocUp);
      document.removeEventListener('pointercancel', onDocCancel);
    };

    track.addEventListener('pointerdown', function (event) {
      if (!lastIndex || event.button !== 0) return;
      // 自愈：上一轮拖动若没收到 pointerup（指针在窗口外松开、弹层被重建），
      // pointerId 会一直挂着，之后每次按下都被当成「已经在拖」直接返回 ——
      // 表现就是滑条彻底不动。这里先确认旧指针是不是真的还在手上。
      if (pointerId !== null) {
        if (track.hasPointerCapture(pointerId)) return;
        releasePointer();
      }
      track.focus({ preventScroll: true });
      pointerId = event.pointerId;
      // 捕获失败不致命：下面的 document 级监听照样跟得到指针。
      try { track.setPointerCapture(pointerId); } catch (_) { /* 捕获不可用时走兜底 */ }
      track.classList.remove('effort-max');
      track.classList.add('dragging');
      paintAt(event.clientX);
    });
    track.addEventListener('lostpointercapture', function (event) {
      if (event.pointerId === pointerId) cancelSliderDrag();
    });
    track.addEventListener('keydown', function (event) {
      let index = activeIndex;
      switch (event.key) {
        case 'ArrowRight': case 'ArrowUp': index++; break;
        case 'ArrowLeft': case 'ArrowDown': index--; break;
        case 'Home': index = 0; break;
        case 'End': index = lastIndex; break;
        default: return;
      }
      event.preventDefault();
      commit(Math.max(0, Math.min(lastIndex, index)));
    });
    syncLevelUI();
  }

  // document 级拖动监听的清理句柄：buildSlider 每次重建时先移除旧监听，
  // 避免模型切换等重建场景下重复挂载、旧闭包误触发。
  let detachSliderDrag = null;
  // 分档滑条（wb-effort）的 document 级监听清理句柄，理由同上。
  let detachEffortDrag = null;
  function buildSlider() {
    cancelSliderDrag();
    render(null, levelList);
    cancelSliderDrag = function () {};
    if (detachSliderDrag) { detachSliderDrag(); detachSliderDrag = null; }
    if (detachEffortDrag) { detachEffortDrag(); detachEffortDrag = null; }
    const spec = thinkingSpec || { mode: 'none' };
    if (spec.mode === 'none' || (spec.mode === 'steps' && !spec.steps?.length)) {
      render(h('div', { class: 'pop-tip' }, '当前模型不支持思考强度'), levelList);
      syncLevelUI = function () {};
      return;
    }
    if (spec.mode === 'steps') {
      buildSteppedSlider(spec);
      return;
    }
    const random = (min, span, unit) => (min + Math.random() * span).toFixed(2) + unit;
    const particles = Array.from({ length: 21 }, (_, i) => {
      const streak = i >= 16;
      return h('span', { class: streak ? 'fs-p streak' : 'fs-p dot', style: {
        '--x': streak ? random(10, 88, '%') : random(4, 92, '%'),
        '--y': streak ? random(4, 11, 'px') : random(3, 12, 'px'),
        [streak ? '--len' : '--s']: streak ? random(18, 20, 'px') : random(2, 2, 'px'),
        '--d': streak ? random(0.9, 1.1, 's') : random(1.6, 2.2, 's'),
        '--dl': random(0, streak ? 1.8 : 2.5, 's'),
        '--tv': streak ? random(70, 60, 'px') : random(40, 70, 'px')
      } });
    });
    render(h('div', { class: 'level-slider-wrap' },
      h('div', { class: 'fancy-slider', id: 'level-slider' },
        h('div', { class: 'fs-track' }, h('div', { class: 'fs-fill' }, particles),
          Array.from({ length: 9 }, (_, i) => h('div', { class: 'fs-dot', 'data-i': i }))),
        h('div', { class: 'fs-thumb' }, h('span', { class: 'fs-tip' })))), levelList);
    const slider = levelList.querySelector('#level-slider');
    const fill = slider.querySelector('.fs-fill');
    const thumb = slider.querySelector('.fs-thumb');
    const tip = slider.querySelector('.fs-tip');
    const dotsEls = slider.querySelectorAll('.fs-dot');
    // 刻度点均匀分布在轨道上
    dotsEls.forEach(function (d, i) {
      d.style.left = (i / Math.max(1, dotsEls.length - 1) * 100) + '%';
    });

    function valToPct(v) {
      if (spec.mode === 'steps') {
        const idx = spec.steps.findIndex(function (s) { return s.value === v; });
        return (idx < 0 ? 0 : idx) / (spec.steps.length - 1) * 100;
      }
      const num = Number(v) || spec.min;
      return (num - spec.min) / (spec.max - spec.min) * 100;
    }
    syncLevelUI = function () {
      const pct = valToPct(thinkingVal);
      const ratio = pct / 100;
      const color = intensityColor(ratio);
      // 小球保持在槽内：中心活动范围 = [半径, 100%-半径]（thumb 24px → 半径 12px）
      const r = 12;
      thumb.style.left = 'calc(' + pct + '% + ' + (r - ratio * 2 * r).toFixed(2) + 'px)';
      fill.style.width = 'calc(' + pct + '% + ' + (r - ratio * 2 * r).toFixed(2) + 'px)';
      slider.style.setProperty('--glow', color);
      slider.style.setProperty('--fxo', (0.45 + ratio * 0.55).toFixed(2)); // 强度越高星尘越亮
      thumb.style.boxShadow = '0 2px 8px rgba(0,0,0,.35), 0 0 ' + (6 + ratio * 14).toFixed(0) + 'px ' + (2 + ratio * 3).toFixed(0) + 'px ' + color;
      fill.style.background = fillGradient(ratio);
      tip.textContent = thinkingLabel();
      dotsEls.forEach(function (d, i) {
        const dp = spec.mode === 'steps'
          ? i / Math.max(1, spec.steps.length - 1) * 100
          : i / (dotsEls.length - 1) * 100;
        d.classList.toggle('active', Math.abs(dp - pct) < 1.5);
      });
      // 最高强度：粒子加速 + 滑块呼吸光晕
      slider.classList.toggle('max', ratio >= 0.995);
    };
    // 拖动中预览档位名。steps 用服务端下发的 label（None/Minimal/…/Max），
    // 缺 label 时退回首字母大写原值；range 的 0 档仍显示「关闭」。
    function previewLabel(v) {
      if (spec.mode === 'steps') {
        const hit = (spec.steps || []).find(function (s) { return s.value === v; });
        return hit ? (hit.label || capitalizeFirst(hit.value)) : capitalizeFirst(v);
      }
      if (!v || v === '0' || v === 'none') return '关闭';
      return v + ' tokens';
    }
    // 指针位置 → 最近档位原值（steps 取最近档；range 对齐步进）
    function nearestValue(clientX) {
      const rect = slider.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      let v;
      if (spec.mode === 'steps') {
        v = spec.steps[Math.round(ratio * (spec.steps.length - 1))].value;
      } else {
        v = String(Math.round((spec.min + ratio * (spec.max - spec.min)) / spec.step) * spec.step);
      }
      return { v: v, ratio: ratio };
    }
    // 拖动预览：滑块线性跟随 + 实时变色（保持槽内）
    function previewAt(ratio) {
      const color = intensityColor(ratio);
      const r = 12;
      thumb.style.left = 'calc(' + ratio * 100 + '% + ' + (r - ratio * 2 * r).toFixed(2) + 'px)';
      fill.style.width = 'calc(' + ratio * 100 + '% + ' + (r - ratio * 2 * r).toFixed(2) + 'px)';
      slider.style.setProperty('--glow', color);
      slider.style.setProperty('--fxo', (0.45 + ratio * 0.55).toFixed(2));
      thumb.style.boxShadow = '0 2px 8px rgba(0,0,0,.35), 0 0 ' + (6 + ratio * 14).toFixed(0) + 'px ' + (2 + ratio * 3).toFixed(0) + 'px ' + color;
      fill.style.background = fillGradient(ratio);
    }
    slider.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      // 命中刻度点：先跳档，再进入拖动（不再 return —— 否则按在刻度点上会拖不动：
      // 既没 setPointerCapture 也没 dragging，按下后移动鼠标无响应，须移走重按才恢复）
      const dot = e.target.closest ? e.target.closest('.fs-dot') : null;
      if (dot) {
        const i = Number(dot.dataset.i);
        const dp = i / Math.max(1, dotsEls.length - 1);
        if (spec.mode === 'steps') {
          thinkingVal = spec.steps[Math.round(dp * (spec.steps.length - 1))].value;
        } else {
          thinkingVal = String(Math.round((spec.min + dp * (spec.max - spec.min)) / spec.step) * spec.step);
        }
        saveThinking();
        syncLevelUI();
        renderModelBtn();
      }
      // 无论命中刻度点与否都进入拖动：指针捕获失败时（指针移出弹层/元素被替换），
      // 全局 pointermove/pointerup 仍能收到事件，拖动不中断。
      try { slider.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件/指针已释放时忽略 */ }
      slider.classList.add('dragging');
      const hit = nearestValue(e.clientX);
      previewAt(hit.ratio); // 线性跟随，不吸附
      tip.textContent = hit.v === thinkingVal ? thinkingLabel() : previewLabel(hit.v);
    });
    // 拖动中的 pointermove / pointerup / pointercancel 挂在 document：
    // slider 的 setPointerCapture 可能失败（指针移出弹层、元素重建等），此时事件
    // 按指针所在元素派发，绑在 slider 上会收不到 → 表现为「拖一下卡住，移走重按才好」。
    // document 级监听无论指针在哪都能收到（拖动不要求指针始终在滑块内）。
    document.addEventListener('pointermove', onSliderMove);
    document.addEventListener('pointerup', onSliderUp);
    document.addEventListener('pointercancel', onSliderCancel);
    detachSliderDrag = function () {
      document.removeEventListener('pointermove', onSliderMove);
      document.removeEventListener('pointerup', onSliderUp);
      document.removeEventListener('pointercancel', onSliderCancel);
    };
    function onSliderMove(e) {
      if (!slider.classList.contains('dragging')) return;
      const hit = nearestValue(e.clientX);
      previewAt(hit.ratio);
      tip.textContent = previewLabel(hit.v);
    }
    function onSliderUp(e) {
      if (!slider.classList.contains('dragging')) return;
      slider.classList.remove('dragging');
      // 松手：吸附最近档位（动画过渡），不关闭弹层
      const hit = nearestValue(e.clientX);
      thinkingVal = hit.v;
      saveThinking();
      syncLevelUI();
      renderModelBtn();
    }
    function onSliderCancel() {
      slider.classList.remove('dragging');
      syncLevelUI();
    }
    cancelSliderDrag = function () {
      if (slider.classList.contains('dragging')) onSliderCancel();
    };
  }
  function syncLevelUI() {} // spec 加载后由 buildSlider 覆盖
  modelBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    const willOpen = modelPop.classList.contains('hidden') && !modelPop.classList.contains('leaving');
    closeAllPops(willOpen ? modelPop : null);
    if (willOpen) {
      modelPop.classList.remove('leaving', 'hidden');
      // 每次打开都把供应商过滤复位：**默认跟随当前生效模型**。
      // 否则上一次「切去别家浏览」的选择会一直留着，而生效模型可能已经
      // 从设置页换成别家的了 —— 顶上显示 A、实际生效的是 B，自相矛盾。
      // 只在本次展开期间保留浏览选择；关掉再开就重新跟随生效模型。
      modelProvFilter = '';
      provListOpen = false;
      loadModels();          // 拉出时加载当前配置的模型与思考分级
      renderModelPop();
    } else {
      hideWithAnim(modelPop);
    }
  });
  renderModelBtn();

  // ---------- 轻量 Markdown 渲染（零依赖） ----------
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function renderMD(src, streaming) {
    if (!src) return '';
    const blocks = [];
    function hold(html) {
      blocks.push(html);
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    }
    function display(html) { return '\n\n' + hold(html) + '\n\n'; }
    function codeBlock(code) { return display('<pre><code>' + escapeHtml(code) + '</code></pre>'); }
    function visual(raw, chart, complete) {
      if (!complete && streaming) return display('<span class="md-drawing" role="status">绘图中…</span>');
      const html = MDVisuals.picture(raw, chart);
      return html ? display(html) : codeBlock(raw);
    }
    // 先按源码顺序识别代码与图形，避免把 HTML 示例或行内代码中的 SVG 当作图形。
    let t = src.replace(/\r\n?/g, '\n').replace(/[\0\x01]/g, '\ufffd');
    t = t.replace(/^(?:[ \t]{0,3})(\x60{3,}|~{3,})([^\n]*)\n([\s\S]*?)(?:^[ \t]*\1[ \t]*(?=\n|$)|(?![\s\S]))|\x60([^\x60\n]+)\x60|(?:<\?xml[^?]*\?>\s*)?<svg(?=[\s/>]|(?![\s\S]))[^>]*?(?:\/>|>[\s\S]*?(?:<\/svg\s*>|(?![\s\S]))|(?![\s\S]))/gim,
      function (match, fence, info, code, inline) {
        if (inline !== undefined) return hold('<code>' + escapeHtml(inline) + '</code>');
        if (!fence) return visual(match, false, /<\/svg\s*>$|^<svg[^>]*\/>$/i.test(match));
        const lang = info.trim().toLowerCase().split(/\s+/)[0];
        const closed = match.slice(match.indexOf('\n') + 1 + code.length).trim() === fence;
        if (lang === 'chart') return visual(code, true, closed);
        if (lang === 'svg' || ((!lang || lang === 'xml') && /^\s*<svg[\s/>]/i.test(code))) {
          return visual(code, false, closed || /<\/svg>\s*$/i.test(code));
        }
        return codeBlock(code);
      });
    // 数学公式：必须同样先于行内规则抽取，否则 \ * ` _ 会被当成 Markdown 处理
    // （例如 $a*b*c$ 会被拆成 <em>、$x_1$ 的下标会被吞）。
    // 零依赖处理：不做排版，仅原样保留源码并加专用样式区分。
    // 支持 $$…$$ / \[…\]（块级）与 $…$ / \(…\)（行内）四种写法。
    // 用 <span> 承载块级样式（CSS display:block），避免 <div> 落进 <p> 造成非法嵌套。
    function holdMath(tex, cls) {
      blocks.push('<span class="' + cls + '">' + escapeHtml(tex.trim()) + '</span>');
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    }
    t = t.replace(/\$\$([\s\S]+?)\$\$/g, function (_, tex) { return holdMath(tex, 'math-block'); });
    t = t.replace(/\\\[([\s\S]+?)\\\]/g, function (_, tex) { return holdMath(tex, 'math-block'); });
    // 行内 $…$：三重约束避免误吞普通文本 ——
    //   ① $ 后非空白；② 结尾前一位非空白；③ 闭合 $ 后不能紧跟数字（挡「价格 $5 到 $10」）
    t = t.replace(/\$(?!\s)([^\n$\0]*[^\s$\0])\$(?!\d)/g, function (_, tex) { return holdMath(tex, 'math-inline'); });
    t = t.replace(/\\\(([\s\S]+?)\\\)/g, function (_, tex) { return holdMath(tex, 'math-inline'); });
    t = escapeHtml(t);
    // 行内代码 / 粗斜体 / 链接
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    t = t.replace(/\[([^\]\n]+)\]\((https?:[^)\s\0]+)\)/g, function (_, label, url) {
      return '<a href="' + url.replace(/\|/g, '%7C') + '" target="_blank" rel="noopener">' + label + '</a>';
    });
    // 标题（h1-h4）
    t = t.replace(/^#### (.*)$/gm, '<h4>$1</h4>');
    t = t.replace(/^### (.*)$/gm, '<h3>$1</h3>');
    t = t.replace(/^## (.*)$/gm, '<h2>$1</h2>');
    t = t.replace(/^# (.*)$/gm, '<h1>$1</h1>');
    // 引用 / 分隔线
    t = t.replace(/^&gt; ?(.*)$/gm, '<blockquote>$1</blockquote>');
    t = t.replace(/^ {0,3}(---+|\*\*\*+)\s*$/gm, '<hr>');
    // 代码与公式已占位，链接地址中的竖线已编码。转义竖线属于单元格，外侧竖线可省略。
    function cells(line) {
      return line.trim().replace(/\\\|/g, '\u0001').replace(/^\||\|$/g, '')
        .split('|').map(c => c.trim().replace(/\u0001/g, '|'));
    }
    const lines = t.split('\n');
    for (let i = 0; i + 1 < lines.length; i++) {
      if (!lines[i].includes('|') || !lines[i+1].includes('|')) continue;
      const header = cells(lines[i]), sep = cells(lines[i+1]);
      if (header.length !== sep.length || !sep.every(c => /^:?-+:?$/.test(c))) continue;
      const aligns = sep.map(c => c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') :
        c.startsWith(':') ? 'left' : '');
      function row(tag, values) {
        return '<tr>' + header.map(function (_, col) {
          const align = aligns[col] ? ' style="text-align:'+aligns[col]+'"' : '';
          return '<'+tag+align+'>'+(values[col] || '')+'</'+tag+'>';
        }).join('') + '</tr>';
      }
      let end = i+2, body = '';
      while (end < lines.length && lines[end].includes('|')) {
        const values = cells(lines[end]);
        if (values.length > header.length) break;
        body += row('td', values);
        end++;
      }
      const html = '<div class="md-table"><table><thead>'+row('th', header)+'</thead>'+
        (body ? '<tbody>'+body+'</tbody>' : '')+'</table></div>';
      lines[i] = '\n\n'+html+'\n\n';
      lines.fill('', i+1, end);
      i = end-1;
    }
    t = lines.join('\n');
    // 无序 / 有序列表（连续行合并）
    t = t.replace(/(?:^|\n)((?:[ \t]*[-*] .+(?:\n|$))+)/g, function (_, list) {
      const items = list.trim().split(/\n/).map(function (l) {
        return '<li>' + l.replace(/^[ \t]*[-*] /, '') + '</li>';
      }).join('');
      return '\n<ul>' + items + '</ul>';
    });
    t = t.replace(/(?:^|\n)((?:[ \t]*\d+\. .+(?:\n|$))+)/g, function (_, list) {
      const items = list.trim().split(/\n/).map(function (l) {
        return '<li>' + l.replace(/^[ \t]*\d+\. /, '') + '</li>';
      }).join('');
      return '\n<ol>' + items + '</ol>';
    });
    // 段落：双换行分段，段内单换行转 <br>；已是块级标签的段不包裹
    t = t.split(/\n{2,}/).map(function (p) {
      const s = p.trim();
      if (!s) return '';
      if (/^<(h\d|ul|ol|pre|blockquote|hr|table|div|\u0000B)/.test(s) || /^\u0000B\d+\u0000$/.test(s)) return s;
      return '<p>' + s.replace(/\n/g, '<br>') + '</p>';
    }).join('\n');
    // 恢复代码块
    return t.replace(/\u0000B(\d+)\u0000/g, function (_, i) { return blocks[+i]; });
  }

  // ---------- 对话面板渲染 ----------
  const messagesEl = $('#messages');
  let msgCol = null;

  function ensureCol() {
    if (!msgCol) {
      msgCol = document.createElement('div');
      msgCol.className = 'msg-col';
      messagesEl.appendChild(msgCol);
      // 「有新内容进入聊天列」的唯一口子是 msgCol.appendChild —— 在这里包一层，
      // 追加**之后**再判断探索分组有没有被插队。
      //
      // ⚠️ 早先把检查挂在 ensureCol() 里是错的：ensureCol() 是 appendChild 的
      // **接收者表达式**，在它求值那一刻新内容还没插进去，分组仍然贴着末尾，
      // 检查恒为真 —— 分组永远不会被收起。差一步的顺序，症状是「该折的没折」。
      const rawAppend = msgCol.appendChild.bind(msgCol);
      msgCol.appendChild = function (node) {
        const r = rawAppend(node);
        if (node !== exploreGroup) syncExploreGroup(msgCol);
        return r;
      };
    }
    return msgCol;
  }

  // ---------- 探索分组：把连续的「搜索 / 读取 / 查看项目」收成一个可折叠块 ----------
  //
  // 为什么合：模型探代码时 read_file / search_files 会连着来十几二十次，
  // 一次一张卡片会把真正的回答挤出视野。收成一块后默认只占一行，
  // 要看细节再展开 —— 与思考过程折叠块（.msg-reasoning）同一套 <details> 做法。
  //
  // 判定「连续」不靠记标志位，靠**分组是否还贴着消息列末尾**：
  // 期间插进任何别的内容（正文、命令、审批、子智能体卡），它就不再是末尾，
  // 下一个探索卡片自然另起一组。少一个状态变量，也不会漏掉某条边界。
  const EXPLORE_KINDS = {
    search_files: '搜索',
    find_files: '搜索',
    read_file: '读取',
    list_dir: '查看'
  };
  // 只有**只读**的探索工具入组。写/改/删要显示 diff，运行命令是显式动作，
  // 都不该被折叠藏起来 —— 折叠的代价是「看不见」，只对可回看的信息才划算。
  const EXPLORE_ORDER = ['搜索', '读取', '查看'];
  let exploreGroup = null;        // 当前还贴着消息列末尾的分组
  let exploreUserToggled = false; // 用户手动展开/收起过：之后不再自动折叠

  function toolLocalName(name) {
    name = typeof name === 'string' ? name : '';
    const i = name.indexOf('.');
    return i > 0 ? name.slice(i + 1) : name;
  }
  // 列里最后一个**元素**子节点：列里还夹着文本节点，直接看 lastChild 会拿到 null。
  function lastElementIn(node) {
    for (let n = node && node.lastChild; n; n = n.previousSibling) {
      if (n.nodeType === 1) return n;
    }
    return null;
  }
  // 分组「是否仍贴着末尾」判定时要忽略的**瞬态**元素。
  //
  // 「等待模型响应」这条提示在每个步骤前都会插到列末尾、工具到达时又被移除。
  // 它不是内容，只是节奏指示器 —— 拿它当插队信号，症状是
  // 「连续 read_file 每次都另起一个『已探索』块」，一次分组彻底失效。
  const TRANSIENT_COL_CLASSES = ['msg-thinking'];
  // isTransientColNode 报告该节点是否只是节奏指示器（会被随即移除）。
  function isTransientColNode(n) {
    if (!n || n.nodeType !== 1) return false;
    for (let i = 0; i < TRANSIENT_COL_CLASSES.length; i++) {
      if (n.classList && n.classList.contains(TRANSIENT_COL_CLASSES[i])) return true;
    }
    return false;
  }
  // lastContentIn 列里最后一个**非瞬态**元素节点。
  //
  // 与 lastElementIn 的区别就是跳过 TRANSIENT_COL_CLASSES ——
  // 少这一个跳过，探索分组在「工具 → 等待提示 → 下一个工具」这个
  // 每个 ReAct 步骤都会出现的节奏里被切得七零八落。
  function lastContentIn(node) {
    for (let n = node && node.lastChild; n; n = n.previousSibling) {
      if (n.nodeType === 1 && !isTransientColNode(n)) return n;
    }
    return null;
  }
  // exploreStillLast 分组是否仍紧贴列末尾（忽略瞬态提示）。
  function exploreStillLast(col) {
    return !!exploreGroup && exploreGroup.parentNode === col &&
      lastContentIn(col) === exploreGroup;
  }
  function exploreCountText(counts) {
    const parts = [];
    EXPLORE_ORDER.forEach(function (k) {
      const n = counts[k] || 0;
      if (n > 0) parts.push(n + ' 次' + k);
    });
    return parts.join(' · ');
  }
  function createExploreGroup() {
    const g = document.createElement('details');
    g.className = 'msg-explore';
    render(h(preact.Fragment, null,
      h('summary', null, h('span', { class: 'ex-title' }, '已探索'), h('span', { class: 'ex-count' })),
      h('div', { class: 'explore-body' })), g);
    g.addEventListener('toggle', function () {
      if (!g._auto) exploreUserToggled = true;
    });
    g._title = g.querySelector('.ex-title');
    g._count = g.querySelector('.ex-count');
    g._body = g.querySelector('.explore-body');
    g._counts = {};
    return g;
  }
  // 折叠禁令 —— 只此一处判定，别让 update / sync / collapse 各判各的：
  // 早先 update 因为有失败强制展开、collapse 又无条件折上，两处各写一套条件，
  // 结果「组内有失败时仍然被折起来」，⛔ 被藏进折叠块 —— 正是这个功能最该避免的事。
  //
  // ⚠️ 这里**只看失败，不看运行中**（2026-09-30 去掉 .msg-tool.running）。
  // 每张新卡片都是 running 状态，而 updateExploreSummary 每次都据此
  // setExploreOpen(true) —— 于是「连续读取十几次」时分组永远是展开的，
  // 十几张卡片把真正的回答挤出视野，正是这个功能要解决的问题本身。
  // 「模型此刻在读什么」由标题上的计数（3 次读取 · 2 次搜索）表达就够了。
  function exploreMustStayOpen(g) {
    const body = g._body;
    // 有失败：⛔ 必须看得见，藏起来等于把「这一步没跑成」藏起来。
    return !!body.querySelector('.msg-tool.denied');
  }
  function updateExploreSummary(g) {
    g._count.textContent = exploreCountText(g._counts);
    const failed = !!g._body.querySelector('.msg-tool.denied');
    g._title.textContent = failed ? '探索有失败项' : '已探索';
    if (exploreMustStayOpen(g)) setExploreOpen(g, true);
  }
  // 写 open 走这里：_auto 用来区分「自动」与「用户点了」，toggle 事件据此记账。
  function setExploreOpen(g, on) {
    if (g.open === on) return;
    g._auto = true;
    g.open = on;
    g._auto = false;
  }
  // 分组不再贴着列末尾 → 自动收起（用户手动开过的除外）。
  function syncExploreGroup(col) {
    if (!exploreGroup) return;
    // 用 exploreStillLast：等待提示这类瞬态节点插在分组之后不算「插队」。
    if (exploreStillLast(col)) return;
    const g = exploreGroup;
    exploreGroup = null;
    if (exploreUserToggled) return;   // 用户自己开着的，不抢
    updateExploreSummary(g);
    if (exploreMustStayOpen(g)) return;
    setExploreOpen(g, false);
  }
  // 主动收起当前探索分组（一轮结束）。用户手动开过的不动 —— 自动折叠抢走
  // 用户的控制权比多占一行更烦人。
  function collapseExploreGroup() {
    if (!exploreGroup) return;
    const g = exploreGroup;
    exploreGroup = null;
    if (exploreUserToggled) return;
    updateExploreSummary(g);
    if (exploreMustStayOpen(g)) return;
    setExploreOpen(g, false);
  }
  function appendExploreCard(card, kind) {
    const col = ensureCol();
    // ⚠️ 用 exploreStillLast（忽略「等待模型响应」这类瞬态节点），不用
    // 「分组是不是最后一个元素」—— 后者会被每个 ReAct 步骤都会出现的
    // 等待提示切掉，症状是「连续读取被拆成一个个单独的『已探索』」。
    if (!exploreStillLast(col)) {
      collapseExploreGroup();   // 上一组已被插队 / 已收尾：先收掉再开新的
      exploreGroup = createExploreGroup();
      exploreUserToggled = false;
      col.appendChild(exploreGroup);   // 追加的是分组本身，包装层会跳过同步
      // 新组立刻折上：不等下一张卡片、也不等轮次收尾。
      // 早先新组是开着的，要等 collapseExploreGroup 才折 ——
      // 于是模型跑的那段时间里它一直摊着，正是要改掉的。
      setExploreOpen(exploreGroup, false);
    }
    const g = exploreGroup;
    g._counts[kind] = (g._counts[kind] || 0) + 1;
    g._body.appendChild(card);
    updateExploreSummary(g);
  }
  // ---------- 工作计时（内核级计时，前端只显示） ----------
  //
  // 计时由服务端算：busy 帧带 started_at（内核的计时起点），idle / work_done
  // 帧带 worked_ms（内核算出的总耗时）。前端在运行中只是把「现在 − 起点」
  // 显示出来，结束时的数字一律用服务端的 worked_ms —— 页面被节流、切到后台、
  // 断线重连都不会让计时走偏（前端自己计时就必然走偏）。
  let workStartedAt = 0;   // 本轮的内核计时起点（Unix 毫秒）
  let workElapsed = null;  // 已结束时的内核耗时（毫秒）；null = 还在跑
  let workTicker = null;
  let workLastBySession = {};   // 会话 → 最近一轮耗时（毫秒），来自服务端的 sessions 帧

  function fmtWork(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
  }

  function formatWorked(ms) {
    return ms > 0 ? '工作了 ' + fmtWork(ms) : '';
  }

  function renderWorkTimer() {
    const el = document.getElementById('wb-work');
    if (!el) return;
    if (workElapsed !== null || !workStartedAt) {
      el.hidden = true;
      el.classList.remove('running');
      return;
    }
    el.textContent = '工作中 ' + fmtWork(Date.now() - workStartedAt);
    el.hidden = false;
    el.classList.add('running');
  }

  function startWorkTimer(startedAt) {
    workStartedAt = startedAt || Date.now();
    workElapsed = null;
    if (workTicker) { clearInterval(workTicker); workTicker = null; }
    workTicker = setInterval(renderWorkTimer, 1000);
    renderWorkTimer();
  }

  function stopWorkTimer(workedMs) {
    if (workTicker) { clearInterval(workTicker); workTicker = null; }
    // 服务端给了就用服务端的；没给（老服务端）才退回本地差值兜底。
    workElapsed = (typeof workedMs === 'number' && workedMs > 0)
      ? workedMs
      : (workStartedAt ? Date.now() - workStartedAt : 0);
    renderWorkTimer();
  }

  // restoreWorkTimer 在会话 id 落定后把服务端记着的「最近一轮耗时」显示出来。
  //
  // 为什么需要它：会话列表帧（带 worked）可能比历史帧先到，那时 sessionID 还是空的，
  // 查不到对应会话的耗时；等会话 id 落定后再取一次。
  function restoreWorkTimer() {
    if (workStartedAt) return;   // 正在跑：以实时计时为准
    const last = workLastBySession[sessionID];
    workElapsed = last ? Number(last) : null;
    renderWorkTimer();
  }

  function clearWorkTimer() {
    if (workTicker) { clearInterval(workTicker); workTicker = null; }
    workStartedAt = 0;
    workElapsed = null;
    const el = document.getElementById('wb-work');
    if (el) el.hidden = true;
  }

  // ---------- 执行过程折叠块 ----------
  //
  // 命令出了结果就收进这个可折叠的 details（默认折着）：
  //   · 折而不是删 —— 命令原文与输出是这一轮的事实，删了再也看不到；
  //   · 但它们不该占着时间线把正文回复顶下去 —— 折起来，正文从回复开始。
  let execFold = null;   // { details, summary, body, count }

  function ensureExecFold(row) {
    if (execFold) return execFold;
    const details = document.createElement('details');
    details.className = 'wb-exec-fold';
    render(h(preact.Fragment, null,
      h('summary', { class: 'wb-exec-fold-summary' }, '执行过程'),
      h('div', { class: 'wb-exec-fold-body' })), details);
    const summary = details.querySelector('summary');
    const body = details.querySelector('.wb-exec-fold-body');
    const parent = row.parentElement;
    if (parent) parent.insertBefore(details, row);
    execFold = { details: details, summary: summary, body: body, count: 0 };
    return execFold;
  }

  // foldCommandRow 把出了结果的命令行（连同输出尾部）收进折叠块。
  function foldCommandRow(row) {
    if (!row) return;
    const tail = row.nextElementSibling;
    const hasTail = tail && tail.classList.contains('wb-command-tail');
    const fold = ensureExecFold(row);
    fold.body.appendChild(row);
    if (hasTail) fold.body.appendChild(tail);
    fold.count += 1;
    fold.summary.textContent = '执行过程（' + fold.count + ' 条命令）';
  }

  // ---------- 任务清单面板（输入卡片上方，可折叠） ----------
  // todo 事件驱动：○待办 / ◐进行中 / ✓完成 / ✕取消；点标题折叠/展开。
  //
  // ⚠️ 位置很要紧：面板在 #composer-wrap 内、#composer **外**（见 index.html），
  //    所以它跟着输入卡片一起浮动，却不受输入卡片的折叠/居中 transform 影响。
  //    早先的做法是 messagesEl.prepend()，把面板塞进滚动容器的最顶部 ——
  //    一旦会话变长、用户往上翻了几屏，面板就跟着滚出可视区，
  //    表现成「模型报『已更新任务列表』但界面什么都看不见」。
  //    放进输入卡片上方后，它任何时候都在视野里，与滚动位置无关。
  //
  // 默认关闭：面板只在**清单非空**时出现。
  // 清单非空 ⟺ AI 真的调用过任务清单 —— 服务端推来的 todos 只有两种情况：
  // ① AI 调了 todo_write；② 载入的会话里存着上次的清单。两种都是「有内容」，
  // 都该显示；而空数组意味着这轮压根没有清单，留一个空壳面板长期占着输入框
  // 上方的一块地方只会碍事，所以直接整个隐藏（见 renderTodoBar 的 empty 分支）。
  let todoBar = null;         // 运行时绑定到 #todo-bar（HTML 里已写好骨架）
  const todoBarEl = $('#todo-bar');
  const TODO_COLLAPSE_KEY = 'cf_todo_collapsed';
  // 折叠状态跨会话保留：用户收起过一次，就不该在每轮工具调用后被强行展开。
  let todoCollapsed = false;
  try { todoCollapsed = localStorage.getItem(TODO_COLLAPSE_KEY) === '1'; } catch (e) {}

  function applyTodoCollapsed() {
    todoBarEl.classList.toggle('collapsed', todoCollapsed);
    const head = todoBarEl.querySelector('.todo-head');
    if (head) head.setAttribute('aria-expanded', todoCollapsed ? 'false' : 'true');
    // 折叠/展开改变了输入卡片的整体高度 → 消息区的底部留白要跟着重算，
    // 否则折叠后最后几条消息会被多出来的空白顶离底部。下一帧量，等样式落定。
    requestAnimationFrame(function () { syncComposerPadding(); });
  }
  function toggleTodoBar() {
    todoCollapsed = !todoCollapsed;
    try { localStorage.setItem(TODO_COLLAPSE_KEY, todoCollapsed ? '1' : '0'); } catch (e) {}
    applyTodoCollapsed();
  }
  function openTaskPlan() {
    if (workbench && workbenchDesktop.matches) workbench.showInspector('plan');
    else toggleTodoBar();
  }
  // 折叠只改类，不重建内容 —— 早先的写法先 toggle 再整表重建，
  // 纯粹是为了刷新标题里的 ▾/▸，现在箭头交给 CSS 的 ::before，不需要重建。
  todoBarEl.querySelector('.todo-head').addEventListener('click', openTaskPlan);
  todoBarEl.querySelector('.todo-head').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTaskPlan(); }
  });

  function renderTodoBar(todos) {
    todoBar = todoBarEl;
    const list = todos || [];
    workbench?.setPlan(list);
    const body = todoBar.querySelector('.todo-body');
    render(list.map((item, index) => h(PlanItem, { key: item.id || index, item })), body);
    // 空清单 → 整个面板隐藏（默认关闭）。先隐藏再返回，
    // 顺便把 body 清空，避免下次出现时闪过上一轮的旧条目。
    if (!list.length) {
      todoBar.querySelector('.todo-count').textContent = '';
      todoBar.classList.add('hidden');
      requestAnimationFrame(function () { syncComposerPadding(); }); // 面板消失后重算底部留白
      return;
    }
    todoBar.classList.remove('hidden');
    const done = list.filter(function (t) { return t.status === 'completed'; }).length;
    todoBar.querySelector('.todo-count').textContent = done + '/' + list.length;
    applyTodoCollapsed();      // 折叠类要在填内容后落好（内部会重算底部留白）
  }
  function PlanItem({ item }) {
    const icon = { pending: '○', in_progress: '◐', completed: '✓', cancelled: '✕' };
    const status = icon[item.status] ? item.status : 'pending';
    return h('div', { class: 'todo-row' },
      h('span', { class: 'todo-icon st-' + status }, icon[status]),
      h('span', { class: 'todo-text' + (['completed', 'cancelled'].includes(status) ? ' done' : '') }, item.content));
  }
  // ---------- 右下角「回到底部」浮动箭头 ----------
  // 会话变长、用户往上翻历史时出现；点击平滑回到底部并恢复自动跟随。
  // 面板本体写在 index.html（#to-bottom），显隐只切 .show 类。
  const toBottomBtn = $('#to-bottom');
  const FOLLOW_NEAR_BOTTOM = 80;  // 距底多少像素内算「在底部」，与输入卡片折叠的阈值同量级
  let followTail = true;          // 是否跟随最新内容（用户主动上滚即置 false）
  function isNearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= FOLLOW_NEAR_BOTTOM;
  }
  function syncToBottomBtn() {
    if (!toBottomBtn) return;
    toBottomBtn.classList.toggle('show', !isNearBottom());
  }
  // 内容追加时的滚底：只在「跟随态」执行。
  // 早先 scrollBottom() 无条件滚底，是「翻不上去」的主要元凶之一 ——
  // 模型流式吐字时每来一小段就把视口拽回底部，用户刚滚上去就被拉回。
  function scrollBottom(force) {
    if (!force && !followTail) {
      syncToBottomBtn();
      return;
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
    followTail = true;
    syncToBottomBtn();
  }
  if (toBottomBtn) {
    toBottomBtn.addEventListener('click', function () {
      followTail = true;
      messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
      syncToBottomBtn();
    });
  }
  function addAssistant(text) {
    const d = document.createElement('div');
    d.className = 'msg-assistant';
    render(h(preact.Fragment, null, text), d);
    ensureCol().appendChild(d);
    scrollBottom();
  }
  // ---------- 消息区底部留白 ≈ 浮动输入卡片的实际高度 ----------
  // #messages 是滚动容器，输入卡片是**绝对定位浮在它上面**的，不占布局空间。
  // 于是必须在滚动内容里留出等高的空白，否则最后几条消息会被卡片永久盖住 ——
  // 滚到底也看不见，和「滚不下去」是同一个症状。
  //
  // 早先写死 padding-bottom:200px，而卡片高度是变数（任务清单展开/折叠、
  // 输入框随打字长高、底栏换行、任务清单列表变长），常量必然对不上。
  // 这里实测高度写进 CSS 变量，用 ResizeObserver 跟着卡片一起变。
  //
  // ⚠️ 这里自己取一次元素，不复用下面那个 `composerWrap`：那个 const 在文件
  //    更靠下的位置声明，在它之前访问会撞 TDZ（const 没有变量提升）。
  const composerPadEl = $('#composer-wrap');
  let lastComposerPad = -1;
  function visibleViewportHeight() {
    let h = window.innerHeight;
    const vv = window.visualViewport;
    if (vv && vv.height) h = Math.min(h, vv.height);
    return h;
  }
  // 「消息列底部淡出带」的高度，与 --composer-pad-bottom 同一套算法。
  // 单独记一份是为了让 ResizeObserver 的「值没变就不写 DOM」判断能独立生效 ——
  // 折叠时 mask 要变但 pad 不变（pad 本来就够），两者不能共用同一个 last 值。
  let lastMaskH = -1;
  function syncComposerPadding() {
    const h = composerPadEl.offsetHeight;
    if (h <= 0) return;
    // 卡片离底部还留了 5vh 的空档，多补一点让最后一条能滚到舒服的位置
    const pad = Math.round(h + visibleViewportHeight() * 0.07);
    if (pad !== lastComposerPad) {   // 值没变就不写 DOM，避免 ResizeObserver 抖动
      lastComposerPad = pad;
      document.documentElement.style.setProperty('--composer-pad-bottom', pad + 'px');
    }
    // 淡出带同样要在初始化时算一次 —— 页面刚加载、用户还没滚动过时
    // 那个 scroll 回调不会跑，若只在那里写，遮罩就一直缺省 200px；
    // 任务清单展开后卡片高过 200px，底部就会露出没被淡出的文字。
    const maskH = Math.round(h + visibleViewportHeight() * 0.05 + 24);
    if (maskH !== lastMaskH) {
      lastMaskH = maskH;
      document.documentElement.style.setProperty('--composer-mask-h', maskH + 'px');
    }
  }
  syncComposerPadding();
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(syncComposerPadding).observe(composerPadEl);
  }
  window.addEventListener('resize', syncComposerPadding);

  // 提及 token 的统一切分规则：`@名字`（不含空白）或 `@"名字"`（名字含空白时用引号）。
  // ⚠️ 两条例外规矩：
  //   ① 只能有**一个**捕获组，且内部不许再嵌套分组 —— String.split 会把**所有**捕获组
  //      都塞进结果数组，多一个组就会把内容多切一份（引号内的名字曾被重复吐出来）。
  //   ② **不加 `g` 标志**：这三处都只用 split（split 本来就会切所有匹配，不需要 g），
  //      而带 g 的正则一旦被谁拿去做 test()/exec() 就会残留 lastIndex、结果飘忽。
  // 输入框镜像高亮、发送前展开别名、抽取待 stage 的文件，三处必须共用这一套。
  const MENTION_SPLIT = /(@"(?:[^"]*)"|@[^\s@]+)/;
  // ＋添加文件插入的是「@文件名」而不是完整路径，真实路径记在这张表里（发送前展开）。
  // ⚠️ 声明必须早于 syncInputMirror 的**首次调用**（那里会 prune），否则会撞 TDZ。
  const { renderUserText, paintTool, appendText, resetText, closeText, ReplyActions, Reasoning, Retry, Steer } =
    window.createChatView({ countLines, MENTION_SPLIT, mentionBody, ensureCol, scrollBottom, renderMD,
      onDelta: delta => { lastReply += delta; } });
  const fileAlias = new Map(); // 提及 token（含 @ 与可能的引号）→ 完整路径
  // 取出 token 里的真正内容（去掉 @ 与可能的引号）
  function mentionBody(tok) {
    const s = String(tok).slice(1);
    return (s.length >= 2 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ? s.slice(1, -1) : s;
  }
  // 渲染 @提及（@技能名 / @文件路径）为蓝色 <span class="at-mention">。两处复用：
  //   ① 消息气泡（addUser）：文件提及**只显示文件名**（title 悬浮看完整路径），
  //      否则一长串路径会把气泡撑爆；
  //   ② 输入框的镜像高亮层（syncInputMirror）：必须**原样显示**——那里就是用户正在编辑的
  //      文字，缩成文件名会与 textarea 的真实内容错位（所以传 { shortenPath: false }）。
  function addUser(text) {
    lastReply = '';
    // 新的一轮开始：上一轮的「执行过程」折叠块就此封口，
    // 否则多轮的命令会全并进第一个块里（回放历史时尤其明显）。
    execFold = null;
    const row = document.createElement('div');
    row.className = 'msg-user';
    const b = document.createElement('div');
    b.className = 'bubble';
    // 原文存在 dataset 上：编辑按钮要靠它与服务端下发的白名单（按 back 匹配）对上号，
    // 提交编辑时也靠它回填输入框。
    // 用 textContent 的渲染结果反推是不行的 —— 提及高亮会把 @路径 缩成文件名。
    b.dataset.rawText = text;
    renderUserText(b, text);
    row.appendChild(b);
    ensureCol().appendChild(row);
    scrollBottom();
    syncComposerMode(); // 用户发出第一句话：输入卡片下放回底部
    syncUserEditButtons();
    return row; // 调用方可能要回滚它（见 submitMessage 的乐观气泡）
  }

  // 可编辑用户消息白名单：由服务端下发的 checkpoints 事件给出（back = 距最后一条提问的距离）。
  // 前端不自己推断「哪几条能编辑」—— 白名单规则（最近 N 条、且必须是纯文本发言）
  // 只有服务端知道，两边各算一份必然会漂。
  //
  // ⚠️ 这里存的是 **back 的集合**，不是「文本 → back」的映射。
  // 早先用 Map<text, back> 靠文本对号，重复提问时就废了：用户连着问两句一样的
  // （「继续」「还是不行」这类高频动作），Map 只留一条、后写的覆盖先写的，于是
  // **第一条**的编辑按钮也拿到最后那条的 back，点下去改错消息。
  // back 本身就是位置（距最后一条提问的距离），按位置定位没有这个歧义。
  let editableBacks = new Set();
  function setEditables(list) {
    editableBacks = new Set();
    (list || []).forEach(function (it) {
      if (it && typeof it.back === 'number' && it.back >= 0) {
        editableBacks.add(it.back);
      }
    });
    syncUserEditButtons();
  }

  // userQuestionRows 返回视图里的「用户提问」行，按时间正序。
  //
  // 必须排除 .msg-steer：它同样带 .msg-user 类（视觉上也是一条用户消息），但插话
  // 不是提问。服务端的 back 由 isUserQuestion（排除 OriginSteer）算出，这里不减
  // 就会数错条数、点第 back 条时改错消息。
  function userQuestionRows() {
    return Array.prototype.slice.call(
      messagesEl.querySelectorAll('.msg-user:not(.msg-steer)'));
  }

  // optimisticBubble 是「本次提交画上去、还没确认落库」的那条用户气泡。
  //
  // 服务端有两条在**落盘之前**就失败的路径：beginRunWait 等 15 秒仍拿不到运行权
  // （另一个标签页在跑同一会话）、以及「会话不存在」。这两种情况下气泡不会被写进
  // 历史，却留在界面上 —— 幻影 .msg-user 会让 userQuestionRows() 多一条，
  // 于是 back = total-1-i 与服务端的 EditableUserMessages 错开一位，
  // ✎ 按钮会改错消息（这正是 2026-09-27 修过一次的错位，此地是复发路径）。
  //
  // 判据用「服务端是否已下发 busy」而不是「气泡还在不在」：
  // busy 到达即代表 RunWithImages 已经把用户消息追加进历史，此刻的 error 是
  // 上游/工具层出的问题，**不该**回滚用户的话。
  let optimisticBubble = null;

  function lastAddedUserRow() {
    const rows = userQuestionRows();
    return rows.length ? rows[rows.length - 1] : null;
  }

  // dropOptimisticBubble 移除未落库的乐观气泡，并复位由它派生的一切。
  function dropOptimisticBubble() {
    if (!optimisticBubble) return false;
    const el = optimisticBubble;
    optimisticBubble = null;
    if (!el.isConnected) return false; // 已被清屏 / 重建
    el.remove();
    // 少了一条用户消息 → back 序号全体前移，必须重挂编辑按钮，
    // 否则用户会拿着错位的 ✎ 去编辑另一条消息。
    editableBacks = new Set();
    syncUserEditButtons();
    return true;
  }

  // 就地刷新每条用户消息上的编辑按钮显隐（历史回放、新消息、白名单更新都会走到这里）。
  function syncUserEditButtons() {
    // 只给当前正在查看的会话挂按钮：后台会话的历史不在视图里，也不该出现可点的编辑。
    const rows = userQuestionRows();
    const total = rows.length;
    rows.forEach(function (row, i) {
      const bubble = row.querySelector('.bubble');
      if (!bubble) return;
      const btn = row.querySelector('.edit-btn');
      const raw = bubble.dataset.rawText || '';
      // back = 距最后一条提问的距离，与服务端 nthLastUserQuestionIndex 同一口径。
      const back = total - 1 - i;
      // 运行中不给编辑入口：这一轮的上下文正在被模型消费，就地改写会让事件与历史错位。
      if (editableBacks.has(back) && !viewRunning()) {
        if (btn) {
          btn.dataset.back = String(back);
        } else {
          // 编辑按钮放在气泡**前面**（HTML 顺序），靠 CSS 的 order 决定视觉位置
          row.insertBefore(makeEditButton(raw, back), bubble);
        }
      } else if (btn) {
        btn.remove();
      }
    });
  }

  // 单条用户消息的「编辑」按钮（气泡左侧，hover 才显形）。
  function makeEditButton(rawText, back) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'edit-btn';
    btn.dataset.back = String(back);
    btn.title = '编辑这条消息并重新发送';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    btn.addEventListener('click', function () {
      startEditMessage(rawText, Number(btn.dataset.back) || 0);
    });
    return btn;
  }
  function addInfo(text) {
    const d = document.createElement('div');
    d.className = 'msg-info';
    render(h(preact.Fragment, null, text), d);
    ensureCol().appendChild(d);
    scrollBottom();
    syncComposerMode();
    return d;
  }
  // 黄色警告：本轮没完成，但不是用户的错（目前只有限流）。
  // 刻意不落进 addError：error 帧会删乐观气泡，于是用户那句提问从界面上凭空消失，
  // 而限流时那句话明明还等着回答 —— 删掉比标红更糟。
  function addWarn(text) {
    const d = document.createElement('div');
    d.className = 'msg-warn';
    render(h(preact.Fragment, null, text), d);
    ensureCol().appendChild(d);
    scrollBottom();
    return d;
  }
  // 工具中文名映射（内置工具 + 内置插件工具）：审批条等只显示短语、不暴露参数的场景使用。
  // 未识别的工具（MCP 插件等）回退显示原始工具名。
  const toolPhrases = {
    read_file:    '读取文件',
    list_dir:     '浏览目录',
    search_files: '搜索文件',
    run_command:  '执行命令',
    write_file:   '写入文件',
    edit_file:    '编辑文件',
    delete_file:  '删除文件',
    save_memory:  '保存记忆',
    todo_write:   '更新任务清单',
    web_fetch:    '读取网页',
    web_search:   '搜索网页',
    create_skill: 'Skill Creator 插件', // 内置插件工具：审批显示「需要审批：Skill Creator 插件」
    delegate_subagents: 'Multi-Agent 插件',
    tool_result_read: '读取外置输出',
    skill_read_resource: '读取技能参考文档',
  };
  function toolPhrase(name) {
    // 与 toolLabel 同一套规则：插件工具（插件名.工具名）按去前缀的本名查表，
    // 兜底也只给中文描述 —— 任何情况下都不把工具 ID 显示给用户。
    //
    // ⚠️ name 可能缺失：历史里确实存在 name 为 undefined 的 tool_use 块
    // （实测某个会话 65 条消息里有 4 个）。裸用 name.indexOf 会抛 TypeError，
    // 而调用点在 replayHistory 里 —— 异常会**中断整次回放**，
    // 导致末尾的 renderSessions 跑不到、侧栏高亮停在上一个会话（2026-09-19 实际故障）。
    name = typeof name === 'string' ? name : '';
    const local = name.indexOf('.') > 0 ? name.slice(name.indexOf('.') + 1) : name;
    return toolPhrases[name] || toolPhrases[local] || '外部能力';
  }

  // 工具卡片文案：中文短语 + 目标（文件名 / 命令）。
  // 只取路径最后一段，避免长路径把卡片撑宽；完整参数仍在 title 悬浮提示里。
  // ⚠️ 未识别的工具**绝不显示工具 ID**（那是系统内部标识），只给中文兜底文案。
  function toolLabel(name, input) {
    // ⚠️ 同 toolPhrase：name 可能为 undefined，必须先归一化再做 indexOf。
    // 缺失时走 default 分支，返回「调用了外部能力」—— 既不崩，也不泄露工具 ID。
    name = typeof name === 'string' ? name : '';
    let arg = '';
    if (input && typeof input === 'object') {
      arg = input.path || input.command || '';
    } else if (typeof input === 'string') {
      try {
        const o = JSON.parse(input);
        if (o && typeof o === 'object') arg = o.path || o.command || '';
      } catch (_) { /* 非 JSON 字符串：忽略 */ }
    }
    arg = String(arg == null ? '' : arg).trim();
    const base = arg.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || arg;
    const named = base.length > 60 ? base.slice(0, 60) + '…' : base;
    const shown = arg.length > 80 ? arg.slice(0, 80) + '…' : arg;

    // 插件工具名形如「插件名.工具名」（如 parallel_search.web_search）：
    // 按去前缀后的本名匹配文案，否则默认分支会把生硬的限定名直接摊给用户。
    let local = name.indexOf('.') > 0 ? name.slice(name.indexOf('.') + 1) : name;
    // 同族工具用前缀匹配：Exa 给的是 web_search_exa / web_fetch_exa，
    // 精确匹配会落到默认分支、把工具 ID 显示给用户。
    if (local.indexOf('web_search') === 0) local = 'web_search';
    else if (local.indexOf('web_fetch') === 0) local = 'web_fetch';
    switch (local) {
      case 'read_file':    return named ? '读取了文件 ' + named : '读取了文件';
      case 'list_dir':     return '查看项目';
      case 'search_files': return '搜索项目';
      case 'write_file':   return named ? '创建 ' + named : '创建了文件';
      case 'edit_file':    return named ? '编辑 ' + named : '编辑了文件';
      case 'delete_file':  return named ? '删除了文件 ' + named : '删除了文件';
      case 'run_command':  return shown ? '运行 ' + shown : '运行了命令';
      // 内置插件工具：工作流中显示「使用插件 XXX」提醒
      case 'create_skill': {
        const skName = (input && typeof input === 'object' && input.name) ? input.name : '';
        return '使用插件 Skill Creator' + (skName ? '：创建技能 ' + skName : '');
      }
      case 'delegate_subagents': {
        let n = 0;
        if (input && typeof input === 'object' && Array.isArray(input.tasks)) n = input.tasks.length;
        return '使用插件 Multi-Agent：并行委派 ' + (n > 0 ? n + ' 个子智能体' : '子智能体');
      }
      case 'save_memory': return '保存了记忆';
      case 'todo_write':  return '更新了任务清单';
      // 读回被外置的工具输出：卡片上直接带出 id 与行区间，
      // 用户能对上「哪次大输出被读了第几行」，而不只是一句「读了东西」。
      case 'tool_result_read': {
        const t = (input && typeof input === 'object') ? input : {};
        const id = t.id ? String(t.id) : '';
        let range = '';
        if (t.start_line) {
          range = ' 第 ' + t.start_line + (t.end_line ? '–' + t.end_line : '') + ' 行';
        }
        return '读取外置输出' + (id ? ' ' + id : '') + range;
      }
      case 'skill_read_resource': {
        const s = (input && typeof input === 'object') ? input : {};
        const label = [s.skill, s.path].filter(Boolean).join(' / ');
        return label ? '读取技能参考文档 ' + label : '读取技能参考文档';
      }
      case 'goal_verify': {
        // 显示判定与轮次：目标模式的价值就在于「判定是可见的」，
        // 只写一句「验证了目标」等于把证据藏起来 —— 那和没有验证没有区别。
        const g = (input && typeof input === 'object') ? input : {};
        const verdict = String(g.verdict || '').toUpperCase();
        const label = { PASS: '目标已验证通过', FAIL: '目标未达成', BLOCKED: '无法观察，未判定', SKIP: '无可观察面' }[verdict]
          || '验证了目标';
        const rd = g.round ? '（第 ' + g.round + '/' + (g.max_rounds || '?') + ' 轮）' : '';
        return '使用插件 目标模式：' + label + rd;
      }
      case 'web_fetch': {
        // 内置 web_fetch 用 {url}；远程 MCP（Parallel）用 {urls:[…]}，两者都取首个地址
        let shown = '';
        if (input && typeof input === 'object') {
          if (input.url) shown = String(input.url);
          else if (Array.isArray(input.urls) && input.urls.length) shown = String(input.urls[0]);
        }
        const sliced = shown.length > 80 ? shown.slice(0, 80) + '…' : shown;
        return sliced ? '读取了网页 ' + sliced : '读取了网页';
      }
      case 'web_search': {
        // 内置 web_search 用 {query}；远程 MCP（Parallel）用 {objective, search_queries}
        let shown = '';
        if (input && typeof input === 'object') {
          if (input.query) shown = String(input.query);
          else if (input.objective) shown = String(input.objective);
          else if (Array.isArray(input.search_queries) && input.search_queries.length) shown = String(input.search_queries[0]);
        }
        const sliced = shown.length > 60 ? shown.slice(0, 60) + '…' : shown;
        return sliced ? '搜索了 ' + sliced : '搜索了网页';
      }
      // 兜底也不能吐工具 ID：工具名是系统内部标识，界面上只给中文能力描述
      default:             return '调用了外部能力';
    }
  }

  const activeTools = new Map();
  let pendingToolEl = null;
  let nextToolKey = 0;
  let currentStep = 0;
  const DIFF_TOOLS = { edit_file: 1, write_file: 1, delete_file: 1 };

  function toolFilePath(name, input) {
    if (!DIFF_TOOLS[toolLocalName(name)]) return '';
    return String(CodeForgeWorkbench.jsonObject(input).path || '').trim();
  }

  function settleToolResult(id, result) {
    const key = id || activeTools.keys().next().value;
    const row = activeTools.get(key);
    if (!row) return;
    activeTools.delete(key);
    const tool = row._wbTool;
    const command = tool.kind === 'terminal' ? CodeForgeWorkbench.commandResult(result) : null;
    if (command) Object.assign(tool, command);
    const failed = result.success === false || (command && command.exit !== null && command.exit !== 0);
    tool.status = failed ? 'failed' : 'success';
    const duration = command && command.duration !== null ? command.duration : tool.historical ? null : Math.round(performance.now() - tool.started);
    const error = failed ? String(result.error || (command && command.note) || '工具没有成功完成') : '';
    paintTool(row, tool, duration, error);
    if (command && command.output.trim() && !tool.historical) {
      const tail = document.createElement('pre');
      tail.className = 'wb-command-tail';
      tail.textContent = command.output.trimEnd().split('\n').slice(-3).join('\n').slice(-1500);
      row.after(tail);
    }
    if (exploreGroup) updateExploreSummary(exploreGroup);
    workbench?.setTool(tool);
    // 命令出了结果就**折起来**（不是删掉）：命令原文与输出留在折叠块里，
    // 展开还能看；折着不占地方，正文回复直接接在后面。
    if (tool.kind === 'terminal') foldCommandRow(row);
  }

  function finishToolRows() {
    for (const row of activeTools.values()) {
      row._wbTool.status = 'unknown';
      paintTool(row, row._wbTool);
      workbench?.setTool(row._wbTool);
    }
    activeTools.clear();
  }

  function addTool(text, opts) {
    opts = opts || {};
    const row = document.createElement('div');
    row.className = 'msg-tool wb-tool-row running';
    row.dataset.state = 'running';
    const input = CodeForgeWorkbench.jsonObject(opts.input);
    const kind = toolLocalName(opts.name) === 'run_command' ? 'terminal' : '';
    const tool = {
      key: opts.id || 'tool-' + (++nextToolKey), label: text, kind: kind,
      path: opts.path || '', diff: opts.diff || '', stats: opts.stats,
      step: opts.historical ? undefined : opts.step || currentStep || undefined, command: input.command || '',
      started: performance.now(), historical: !!opts.historical, status: 'running'
    };
    row._wbTool = tool;
    paintTool(row, tool);
    if (kind || tool.path || tool.diff) {
      const open = function () {
        if (kind) workbench?.openCommand(tool.key);
        else workbench?.openDiff({
          path: tool.path, diff: tool.diff, stats: tool.stats, step: tool.step,
          preview: tool.status !== 'success' && !!tool.diff
        });
      };
      row.classList.add('clickable');
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.title = kind ? '在检视栏打开终端' : '在检视栏查看文件改动';
      row.addEventListener('click', open);
      row.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); }
      });
    }
    const group = EXPLORE_KINDS[toolLocalName(opts.name)];
    if (group) appendExploreCard(row, group);
    else ensureCol().appendChild(row);
    activeTools.set(tool.key, row);
    workbench?.setTool(tool);
    scrollBottom();
  }

  function addError(text) {
    const d = document.createElement('div');
    d.className = 'msg-error';
    render(h(preact.Fragment, null, text), d);
    ensureCol().appendChild(d);
    scrollBottom();
    syncComposerMode();
  }

  // ---------- 子智能体进度卡片 ----------
  // 每个子任务一张卡片（按 id 复用），status: started → running → completed/failed。
  // 失败红、完成绿、运行中 spinner；detail 单行展示工具活动，summary 悬浮可见。
  const subagentCards = new Map();
  function addSubagentCard(sa) {
    const id = sa.id || 'sub';
    const status = sa.status || 'running';
    let card = subagentCards.get(id);
    if (!card) {
      card = document.createElement('div');
      card.className = 'msg-subagent';
      card.dataset.subagent = id;
      ensureCol().appendChild(card);
      subagentCards.set(id, card);
    }
    card.dataset.status = status;
    const MODE_LABEL = { implement: '实现', explore: '探索', verify: '验证' };
    if (sa.summary) card.title = sa.summary;
    let detail = sa.detail || card.dataset.detail || '';
    if (sa.summary && (status === 'failed' || status === 'completed')) {
      const limit = status === 'failed' ? 100 : 120;
      detail = (status === 'failed' ? '失败：' : '') + sa.summary.slice(0, limit) + (sa.summary.length > limit ? '…' : '');
    }
    card.dataset.detail = detail;
    render(h(preact.Fragment, null,
      h('span', { class: 'sub-badge' }, (MODE_LABEL[sa.mode] || '探索') + ' · ' + id),
      h('span', { class: 'sub-label' }),
      h('span', { class: 'sub-detail' }, detail)), card);
    scrollBottom();
  }
  // 新一轮对话开始（busy）时清空子智能体卡片缓存，避免跨轮复用旧 DOM
  function resetSubagentCards() {
    subagentCards.clear();
  }

  // 把后端抛出的 LLM 错误串分类成一句人话，供最终错误显示（「出错了」）使用。
  // 与 retryReasonBrief 的区别：这里不只给「上游限流」这种标签，而是直接给可理解的原因，
  // 优先识别配额耗尽这类永久性错误（重试无用，必须明确告诉用户去充值/换密钥）。
  function describeLLMError(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '未知错误';
    const low = s.toLowerCase();
    if (/quota_exceeded|quota exceeded|insufficient_quota|insufficient quota|balance|欠费|余额不足/.test(low)) {
      return '模型配额已用尽（余额不足或额度用尽）。请在「设置 > 模型」中更换模型、充值或更换 API Key 后重试。';
    }
    // 模型不支持图片输入
    if (/cannot read.*image|does not support image|image.*not support|unsupported image|image input.*not supported/i.test(s)) {
      return '当前模型不支持图片输入。请在「设置 > 模型」中切换到支持多模态的模型（如 GPT-4o、Claude 3.5 Sonnet 等），或移除图片后重试。';
    }
    // 上游错误体里的 message 常是现成的人话（如「该模型当前访问量过大，请您稍后再试」），
    // 优先带出来；没有才按 HTTP 状态码分类给通用提示。
    const msg = s.match(/"message"\s*:\s*"([^"\\]{1,120})"/);
    if (msg) return msg[1];
    const m = s.match(/\((\d{3})\)/);
    const code = m ? Number(m[1]) : 0;
    if (code === 401) return 'API 密钥无效或未授权（401）。请在「设置 > 模型」中检查密钥。';
    if (code === 403) return '当前密钥无权限访问该模型（403）。请在「设置 > 模型」中更换模型或密钥。';
    if (code === 429) return '请求过于频繁（429），请稍后再试。';
    if (code >= 500) return '上游服务异常（' + code + '），请稍后再试。';
    return s;
  }

  // 把后端原始错误串压成一句人话：用户第一眼要的是「为什么失败」，不是 HTTP 报文。
  // 例：'LLM 请求失败 (429): {"error":{"code":"1305","message":"该模型当前访问量过大，请您稍后再试"}}'
  //     → '上游限流：该模型当前访问量过大，请您稍后再试'
  function retryReasonBrief(reason) {
    const s = String(reason == null ? '' : reason).trim();
    if (!s) return '未知原因';
    let brief;
    const m = s.match(/\((\d{3})\)/);
    if (m) {
      const code = Number(m[1]);
      if (/quota_exceeded|quota exceeded|insufficient_quota|insufficient quota/i.test(s)) {
        brief = '模型配额已用尽';
      } else if (code === 429) brief = '上游限流';
      else if (code === 503) brief = '上游过载';
      else if (code === 502 || code === 504) brief = '上游网关异常';
      else if (code >= 500) brief = '上游服务异常';
      else if (code >= 400) brief = '请求被上游拒绝';
      else brief = '上游返回 ' + code;
    } else if (/timeout|timed out|超时/i.test(s)) {
      brief = '请求超时';
    } else if (/EOF|connection reset|refused|no such host|Bad Gateway|dial tcp/i.test(s)) {
      brief = '网络连接异常';
    } else {
      brief = '网络异常';
    }
    // 上游错误体里常带一句现成的人话（如「该模型当前访问量过大，请您稍后再试」），尽量带出来
    const msg = s.match(/"message"\s*:\s*"([^"\\]{1,80})"/);
    return msg ? brief + '：' + msg[1] : brief;
  }

  // 上游瞬时故障自动重试提示：样式同「编辑文件」类文字条目，点击展开/收起完整错误原因。
  //
  // ⚠️ 与下面的 resumeRingEl 是两件事，名字刻意不共用 retry：
  //   retry*   = 上游自己重试，前端只是把「正在重试」透出来；
  //   resume*  = 这一轮没跑完（打断 / 报错 / 刷新），由用户点一下**接着跑**。
  // 后者发的是普通用户消息「继续」，不截断历史、不回退文件。
  let retryEl = null;
  // 未回复打断的「继续」圆环：用户在模型未回复前点击打断，显示圆环，点击接着跑。
  let resumeRingEl = null;
  let hasModelReplied = false; // 标记模型是否已开始回复（收到 text/reasoning/tool_call）
  function addRetry(reason, attempt, maxAttempts) {
    const brief = retryReasonBrief(reason);
    // 次数信息直接写进主文案：只给一句笼统的「正在重试」，用户分不清偶发抖动与持续故障
    const times = attempt > 0
      ? '（第 ' + attempt + (maxAttempts > 0 ? '/' + maxAttempts : '') + ' 次 · ' + brief + '）'
      : '（' + brief + '）';
    if (!retryEl) {
      retryEl = document.createElement('div');
      retryEl.className = 'msg-tool retry';
      retryEl.title = '查看完整错误信息';
      ensureCol().appendChild(retryEl);
      scrollBottom();
    }
    render(h(Retry, { reason, times }), retryEl);
  }
  function removeRetry() {
    if (retryEl) { retryEl.remove(); retryEl = null; }
  }
  // 未回复打断的「继续」圆环
  function showResumeRing() {
    if (resumeRingEl) return;
    resumeRingEl = document.createElement('button');
    resumeRingEl.type = 'button';
    resumeRingEl.className = 'resume-ring';
    resumeRingEl.title = '继续这一轮（保留已完成的记录，不回退文件，不新增提问）';
    // 图标用「向右的箭头」而不是刷新循环：这里的动作是**接着往下跑**，不是重来。
    resumeRingEl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
    resumeRingEl.addEventListener('click', function () {
      sendContinueRequest();
    });
    ensureCol().appendChild(resumeRingEl);
    scrollBottom();
  }
  function removeResumeRing() {
    if (resumeRingEl) { resumeRingEl.remove(); resumeRingEl = null; }
  }

  // 打断 / 报错 / 刷新重连后接着跑：让服务端从断点续跑。
  //
  // ⚠️ 这里刻意**不**再发一句字面量「继续」当用户消息。早先 sendAsUserText('继续')
  // 会在历史里留下一条用户从未说过的假提问：历史回放时它仍在（用户会问
  // 「我什么时候说过继续」），而且模型分不清「被打断后接着跑」与「用户新提了
  // 一个要求」，容易把已经做完的部分再做一遍。服务端 ContinueTurn 不追加任何
  // 消息，只把「本轮是继续上一轮」作为一次性系统提示挂上。
  //
  // 同样**不**走旧的「断点重试」（截断该轮 + 回退文件）：那套语义会把已经跑完的
  // 工具调用与结果从历史里删掉、并把改过的文件退回原样 —— 用户看到的就是
  // 「操作记录全没了」（2026-09-22 反馈）。打断之后该做的是接着跑，不是重来；
  // 真要重来，「重新生成」与「编辑重发」才是那条显式的破坏性入口。
  function sendContinueRequest() {
    removeResumeRing();
    if (anyRunning() || sending || !wsReady) { addInfo('正在处理中，请稍候'); return; }
    if (!sessionID) { removeResumeRing(); return; }
    sending = true;
    if (!wsSend({ type: 'continue_turn', session_id: sessionID, thinking: thinkingVal })) {
      sending = false;
      addError('未连接到服务，请稍候重试');
      return;
    }
    showThinking();
  }

  // ---------- 可复用操作选择面板（ActionPanel）：输入框上方多选 / 用户输入 / 多页 ----------
  // 配置（spec）：
  //   title     面板标题（如「计划书已生成」）
  //   pages     [{ title?, options: [{label, primary?, send?, value?}] }]
  //               option.send    点击后要发送的文本（可含 {input} 占位，替换为用户输入）
  //               option.value   有值时不发送，而是回调 onPick(value)（自定义动作）
  //               option.primary 主按钮（强调色）
  //   placeholder 底部输入框占位（提供 = 显示用户输入行；发送即调用 options 中 send 含 {input} 的项）
  //   onPick    自定义动作回调（value 型 option 触发）
  // 关闭动作：任何 option / 关闭按钮 / 输入发送后都会收起面板。
  let actionPanelShown = false; // 本轮回复是否已触发过（避免 idle 反复弹）
  function showActionPanel(spec) {
    const host = $('#action-panel');
    if (!host) return;
    const pages = spec.pages?.length ? spec.pages : [{ options: spec.options || [] }];
    const hasInput = !!spec.placeholder;
    host.classList.add('visible');
    host.classList.toggle('multi-page', pages.length > 1);
    host.classList.toggle('has-input', hasInput);
    let input;
    function handleOption(opt) {
      if (!opt) return hideActionPanel();
      if (opt.value !== undefined) {
        hideActionPanel();
        opt.onPick?.(opt.value);
        return;
      }
      const text = (opt.send || '').replace(/\{input\}/g, () => input?.value.trim() || '');
      if (!text) return input?.focus();
      hideActionPanel();
      sendAsUserText(text);
    }
    function draw(index) {
      const page = pages[index];
      const options = page.options || [];
      const submit = () => handleOption(options.find(o => o.send !== undefined));
      render(h(preact.Fragment, null,
        h('div', { class: 'ap-header' },
          h('span', { class: 'ap-title' }, page.title || spec.title || '选择操作'),
          h('button', { type: 'button', class: 'ap-close', title: '关闭', onClick: hideActionPanel }, '×')),
        h('div', { class: 'ap-body' }, options.map(opt =>
          h('button', { type: 'button', class: 'ap-opt' + (opt.primary ? ' primary' : ''),
            onClick: () => handleOption(opt) }, opt.label))),
        hasInput && h('div', { class: 'ap-foot has-input' },
          h('input', { type: 'text', class: 'ap-input', placeholder: spec.placeholder, autoComplete: 'off',
            ref: el => { input = el; }, onKeyDown: e => {
              if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); submit(); }
            } }),
          h('button', { type: 'button', class: 'ap-go', onClick: submit }, '发送')),
        pages.length > 1 && h('div', { class: 'ap-pages' }, pages.map((p, i) =>
          h('button', { type: 'button', class: 'ap-dot' + (i === index ? ' on' : ''),
            'aria-label': p.title || '第 ' + (i + 1) + ' 页', onClick: () => draw(i) })))), host);
    }
    render(null, host);
    draw(0);
    input?.focus();
  }
  function hideActionPanel() {
    const host = $('#action-panel');
    if (host) host.classList.remove('visible');
  }
  // 发送一条用户消息（复用输入框提交链路：别名展开 / 气泡 / 发送）。运行中不允许。
  function sendAsUserText(text) {
    if (anyRunning() || !text || !wsReady) { if (text) addError('正在处理中，请稍后再试'); return; }
    // 直接走 form.requestSubmit：会把 input 的内容清空并显示气泡 —— 但我们要发送的是
    // 面板触发的文本，不是输入框内容。为了复用展开链路，先临时借用 input。
    if (!input) return;
    const keep = input.value;
    sending = false;
    setInputValue(text);
    form.requestSubmit();
    setInputValue(keep);
  }
  // @plan 计划书回复完成后：输入框上方弹出「直接发送 / 取消」（可复用 ActionPanel）。
  function maybeShowPlanActions() {
    if (actionPanelShown || anyRunning()) return;
    // 只认用户主动 @plan（允许 @ plan / 大小写），别被回复里的「计划书」字样误触发
    if (!lastUserText || !/@\s*plan/i.test(lastUserText)) return;
    actionPanelShown = true;
    showActionPanel({
      title: '计划书已生成，接下来？',
      pages: [{
        title: '计划书已生成，接下来？',
        options: [
          { label: '直接发送（按计划执行）', primary: true,
            send: '请按照上面的计划书开始执行{input}' },
          { label: '取消', value: 'cancel' }
        ]
      }],
      placeholder: '补充指令（可选，随发送带上）'
    });
  }
  // 发送新消息时重置 ActionPanel 触发状态（下一条 @plan 仍能弹）
  function resetPlanActions() { actionPanelShown = false; }

  // 回复结束后的操作栏：复制 / 重新生成 / 模型名 / 工作耗时
  function effectiveModelInfo() {
    const hasOverride = !!(sessionID && sessionModelId);
    const sameCtx = ctxUsage && (!ctxUsage.session_id || ctxUsage.session_id === sessionID);
    const ctxId = sameCtx ? String(ctxUsage.model_id || '').trim() : '';
    const ctxName = sameCtx ? String(ctxUsage.model || '').trim() : '';
    const effId = hasOverride ? sessionModelId : (model || ctxId);
    const ctxMatchesEff = ctxName && (!effId || !ctxId || ctxId === effId);
    const effName = hasOverride
      ? (sessionModelName || sessionModelId)
      : (modelName || (ctxMatchesEff ? ctxName : '') || model || ctxName || ctxId);
    return { id: effId, name: effName };
  }

  function syncActionWorkTime(workedMs, force) {
    const bars = messagesEl.querySelectorAll?.('.msg-actions');
    const last = bars && bars[bars.length - 1];
    if (!last || typeof last._renderActions !== 'function') return;
    if (typeof workedMs === 'number' || force || last.dataset.hasModel !== '1' || last.dataset.fromReplay === '1') {
      last._renderActions(workedMs);
    }
  }

  function addActions(replyText, workedMs, fromReplay) {
    const col = ensureCol();
    const goal = lastAddedUserRow();
    let resultBody = null;
    for (let item = goal ? goal.nextElementSibling : col.firstElementChild; item; item = item.nextElementSibling) {
      if (item.classList.contains('msg-actions')) return;
      if (item.classList.contains('msg-assistant')) resultBody = item;
    }
    const lastStatus = taskStatuses.get(sessionID);
    if (resultBody && lastStatus !== 'error' && lastStatus !== 'cancelled') resultBody.classList.add('wb-result-body');
    // 「执行记录」汇总块去掉：文件改动与命令输出在检视栏里都有，
    // 时间线再挂一份只是把正文回复往下挤。
    const bar = document.createElement('div');
    bar.className = 'msg-actions';
    if (fromReplay) bar.dataset.fromReplay = '1';

    function regenerate() {
      if (anyRunning() || !lastUserText || !wsReady) return;
      // 删除本列中用户消息之后的旧回复（思考/正文/工具/操作栏），原位等待新回复
      const col = bar.closest('.msg-col');
      if (col) {
        let node = col.lastChild;
        while (node) {
          const prev = node.previousSibling;
          if (node.classList && node.classList.contains('msg-user')) break;
          if (node._wbTool) workbench?.removeTool(node._wbTool.key);
          node.remove();
          node = prev;
        }
      }
      // 重置流式状态：新一轮内容继续写入这一列
      resetText();
      reasonEl = null; reasonBuffer = '';
      lastReply = '';
      msgCol = col || null;
      wsSend({
        type: 'regenerate',
        session_id: sessionID,
        thinking: thinkingVal
      });
    }
    let currentMs = typeof workedMs === 'number'
      ? workedMs
      : (workElapsed != null ? workElapsed : Number(workLastBySession[sessionID]) || 0);
    bar._renderActions = function (ms) {
      if (typeof ms === 'number') currentMs = ms;
      const eff = effectiveModelInfo();
      bar.dataset.hasModel = eff.name || eff.id ? '1' : '0';
      const workedText = formatWorked(currentMs);
      render(h(ReplyActions, { replyText, modelName: eff.name, model: eff.id, workedText, regenerate,
        onError: () => showBanner('复制失败，请检查剪贴板权限。', 'error') }), bar);
    };
    bar._renderActions(currentMs);
    ensureCol().appendChild(bar);
    scrollBottom();
  }
  let pendingApprovalJump = '';

  function approvalCard(id) {
    return Array.from(messagesEl.querySelectorAll('.msg-approval')).find(function (card) {
      return card.dataset.approvalId === id && !card.classList.contains('decided') && !card.classList.contains('expired');
    });
  }

  function addApproval(req) {
    if (!req.approval_id || req.session_id !== sessionID || approvalCard(req.approval_id)) return;
    const wrap = document.createElement('div');
    wrap.className = 'msg-approval wb-approval';
    wrap.dataset.approvalId = req.approval_id;
    if (req.subagent_id) wrap.classList.add('from-subagent');
    const details = CodeForgeWorkbench.jsonObject(req.detail);
    const action = details.command || details.path || req.action;
    let pending = false;
    function decide(approved) {
      if (pending || wrap.classList.contains('expired') || wrap.classList.contains('decided')) return;
      if (!wsSend({ type: 'hitl_decision', approval_id: req.approval_id, approved: approved })) {
        showBanner('连接已断开，审批未提交。', 'error');
        return;
      }
      pending = true;
      paint();
    }
    function paint(result) {
      const title = '需要审批 · ' + toolPhrase(req.tool) + (req.subagent_id ?
        ' · 子任务 ' + req.subagent_id + (req.subagent_mode === 'implement' ? ' · 实现' : ' · 探索') : '');
      const button = (cls, label, onClick, disabled = pending) =>
        h('button', { type: 'button', class: cls, onClick, disabled }, label);
      render(h(preact.Fragment, null,
        h('div', { class: 'approval-text' }, result || (pending ? '正在提交审批决定…' : title)),
        !!action && h('pre', { class: 'approval-preview' }, String(action).slice(0, 2000)),
        !!req.reason && h('span', { class: 'approval-reason' }, req.reason),
        !result && h('div', { class: 'approval-btns' },
          button('approval-btn approve', '允许一次', () => decide(true)),
          button('approval-btn reject', '拒绝', () => decide(false)),
          !!req.diff && button('wb-button', '查看改动预览', () =>
            workbench?.openDiff({ path: details.path || req.action, diff: req.diff, preview: true }), false))), wrap);
    }
    wrap.finishApproval = paint;
    paint();
    ensureCol().appendChild(wrap);
    syncComposerMode();
    scrollBottom();
    if (pendingApprovalJump === req.approval_id) {
      pendingApprovalJump = '';
      focusApproval(wrap);
    }
  }

  function focusApproval(card) {
    followTail = false;
    card.scrollIntoView({ block: 'center' });
    card.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function goApproval(req) {
    if (req.session_id !== sessionID) {
      if (sessionChanging || workspaceChanging || sending) {
        showBanner('正在切换任务，请稍候。', 'info');
        return;
      }
      pendingApprovalJump = req.approval_id;
      loadSession(req.session_id);
      return;
    }
    const current = approvalCard(req.approval_id);
    if (current) focusApproval(current);
  }

  function expireApprovals(keepIds) {
    for (const card of messagesEl.querySelectorAll('.msg-approval:not(.decided):not(.expired)')) {
      if (keepIds && keepIds.has(card.dataset.approvalId)) continue;
      workbench?.resolveApproval(card.dataset.approvalId);
      card.classList.add('expired');
      card.finishApproval('审批已结束');
    }
  }

  // ---------- WebSocket：接入真实模型 ----------
  let ws = null;
  let wsReady = false;
  let composerEpoch = 0;
  let sessionChanging = false;
  let workspaceChanging = false;
  let pendingUploads = 0;
  let uploadQueue = Promise.resolve();
  let sending = false;
  let pendingSearchJump = null;
  const uploadAliasWorkspace = new Map();

  let thinkingEl = null;      // 「等待模型响应」提示
  let reasonEl = null;        // 当前思考过程折叠块
  let reasonBuffer = '';
  let reasonPinned = false;   // 用户是否手动上翻了思考过程（上翻时不自动贴底）
  let lastReply = '';         // 本轮回复全文（供复制/操作栏）
  let lastUserText = '';      // 最近一次用户消息（供重新生成）

  // ---------- 并发会话的视图状态 ----------
  //
  // 服务端按会话分运行槽（pkg/server/ws_handler.go 的 c.runs[sessionID]），
  // 同一连接上**允许多个会话同时跑**。所以「正在跑」不是一个布尔、
  // 「这一轮属于谁」也不是一个 id —— 单槽记不住并发，历史上就是因此
  // 把 A 的输出画进了 B 的屏幕（详见下面 frameIsMine 的注释）。
  //
  // runningSessions：此刻有循环在跑的会话 id 集合。

  const taskStatuses = new Map();
  // streams：每个会话「已流出但尚未落盘」的思考/正文片段，sessionID -> {reason, text}。
  // 分桶的原因：切到别的会话时那一会话仍在流式输出，帧照样到达。若只有一个
  // runText，别的会话的增量会污染当前这一屏；而 replayHistory 切回来时又会
  // 把这坨被污染的内容当作「本会话的未落盘片段」补上去 —— 刷新不但没修好，
  // 还把污染重新贴了一遍。


  // 当前视图这个会话此刻是否在跑。
  // 转向/打断、发送键三态、idle 收尾都只认它。
  function viewRunning() { return !!sessionID && runningSessions.has(sessionID); }
  // 本连接是否有任务在跑（不分哪个会话）。用于「正在处理中，请稍候」这类
  // 全局串行化守卫 —— 那些操作确实不该与任何一轮并行。
  function anyRunning() { return runningSessions.size > 0; }
  // frameIsMine：这一帧是否属于**当前视图**的会话。
  //
  // 这是唯一该用的归属判据。原先用的是 runAway()，它问的是「我追踪的那
  // **一个**运行槽是否在当前视图」，不是「**这一帧**是不是当前视图的会话」。
  // 只有一个任务在跑时两者等价（所以一直没暴露）；两个会话并发时立刻分叉：
  // busy 会把单槽改写成最后到达的那个会话，此后另一个会话的流式帧全部
  // 通过守卫、被 appendText/addTool 画进当前这一屏，两屏内容互相覆盖。
  //
  // 老服务端不带 session_id 时按原样放行 —— 与既有守卫口径一致，不因升级卡住。
  function frameIsMine(ev) {
    return !ev.session_id || ev.session_id === sessionID;
  }
  // 取某会话的流式片段桶（不存在就建）。sid 为空时归到当前视图。
  function streamOf(sid) {
    return sessionState.stream(sid || sessionID);
  }

  // 首帧该开哪个会话：
  //   1. 地址栏带 ?s=<会话ID> —— codeforge -continue / -resume 的深链，优先照办；
  //   2. 否则回到本工作区最近更新的那条（刷新/重启自动恢复）。
  // 深链会话属于别的工作区时先切工作区再载入：在一个项目里回放另一个项目的
  // 对话，模型下一步改的就是错项目的文件。
  function restoreStartSession() {
    // 开场自动恢复（不论深链还是最近会话）都属于「回放历史」：
    // 位置修正要直接落位，不该让用户看见输入卡片从中间滑到底部。
    composerSnap = true;
    const id = consumeSessionDeepLink();
    if (!id) {
      if (sessionsCache.length) loadSession(sessionsCache[0].id);
      return;
    }
    const meta = sessionsCache.find(function (s) { return s.id === id; });
    const target = meta ? (meta.workspace || '') : '';
    if (target && target !== workspaceRoot) {
      addInfo('该会话属于 ' + target + '，正在切换工作区');
      Promise.resolve(setWorkspace(target)).then(function (r) {
        if (r && r.ok === false) addError('切换工作区失败：' + (r.error || '') + '，已在原工作区打开该会话');
        loadSession(id);
      });
      return;
    }
    loadSession(id);
  }

  function consumeSessionDeepLink() {
    try {
      const u = new URL(location.href);
      const id = u.searchParams.get('s') || '';
      if (!id) return '';
      // 用完即摘：留在地址栏里会让下一次刷新强行跳回这条会话，盖掉用户后来的选择
      u.searchParams.delete('s');
      history.replaceState(null, '', u.toString());
      return id;
    } catch (e) {
      return '';
    }
  }

  function wsSend(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }
  // 上报页面可见性：窗口在前台可见（用户正看着）时，任务完成不弹系统通知。
  // 连接建立时上报一次，之后每次切换标签页/最小化/回到前台都上报。
  function sendVisibility() {
    wsSend({ type: 'visibility', hidden: !!document.hidden });
  }
  document.addEventListener('visibilitychange', sendVisibility);

  // ---------- 上下文占用进度条（底部栏右侧）----------
  // 服务端在「切换会话 / 新建会话 / 每轮 idle」时下发 {type:'context', ...}；
  // 前端打开明细时再主动拉一次，保证数字是当前会话的。
  const ctxMeter = $('#ctx-meter');
  const ctxFill = $('#ctx-fill');
  const ctxPct = $('#ctx-pct');
  const ctxPop = $('#ctx-pop');
  const composerCtxRing = document.getElementById('composer-ctx-ring');
  const composerCtxPath = document.getElementById('composer-ctx-path');
  const composerBox = composerCtxRing?.parentElement || document.getElementById('composer');
  let ctxUsage = null;   // 最近一次下发的上下文占用数据

  function roundedRectPerimeterPath(w, h, radius, inset) {
    const x0 = inset;
    const y0 = inset;
    const x1 = w - inset;
    const y1 = h - inset;
    const cx = w / 2;
    const rx = Math.max(0, Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2));
    return [
      'M', cx, y0,
      'L', x1 - rx, y0,
      'A', rx, rx, 0, 0, 1, x1, y0 + rx,
      'L', x1, y1 - rx,
      'A', rx, rx, 0, 0, 1, x1 - rx, y1,
      'L', x0 + rx, y1,
      'A', rx, rx, 0, 0, 1, x0, y1 - rx,
      'L', x0, y0 + rx,
      'A', rx, rx, 0, 0, 1, x0 + rx, y0,
      'L', cx, y0,
      'Z'
    ].join(' ');
  }

  function syncComposerCtxRingLayout() {
    if (!composerCtxRing || !composerCtxPath || !composerBox) return;
    const w = composerBox.offsetWidth;
    const h = composerBox.offsetHeight;
    if (w <= 4 || h <= 4) return;
    const radius = Math.max(0, (parseFloat(getComputedStyle(composerBox).borderTopLeftRadius) || 16) - 0.5);
    composerCtxRing.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    composerCtxPath.setAttribute('d', roundedRectPerimeterPath(w, h, radius, 1));
  }

  if (typeof ResizeObserver === 'function' && composerBox) {
    new ResizeObserver(syncComposerCtxRingLayout).observe(composerBox);
  }
  window.addEventListener('resize', syncComposerCtxRingLayout);

  // ---------- 网页内顶部通知横幅（可复用，**不用浏览器 Notification**）----------
  const topBanner = document.getElementById('top-banner');
  let bannerTimer = 0;
  function showBanner(msg, level, sticky) {
    if (!topBanner) return;
    topBanner.textContent = String(msg == null ? '' : msg);
    topBanner.className = 'top-banner ' + (level || 'info');
    void topBanner.offsetWidth; // 强制重排，连续两次也能重播进入动画
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = 0; }
    if (!sticky) {
      bannerTimer = setTimeout(hideBanner, level === 'error' ? 6000 : 4000);
    }
  }
  function hideBanner() {
    if (!topBanner) return;
    topBanner.classList.add('hidden');
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = 0; }
  }

  // 把 token 数缩写成 12.3k / 1.2M（明细与提示里空间有限）。
  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }

  function resolveApprovalCard(ev) {
    if (!ev || !ev.approval_id) return;
    workbench?.resolveApproval(ev.approval_id);
    const wrap = approvalCard(ev.approval_id);
    if (!wrap) return;
    wrap.finishApproval(ev.cancelled ? '审批已结束' : ev.approved ? '已允许本次操作' : '已拒绝本次操作');
    wrap.classList.add(ev.cancelled ? 'expired' : 'decided');
  }

  function renderCtxUsage(d) {
    ctxUsage = d || null;
    workbench?.setContext(ctxUsage);
    if (ctxUsage && (!ctxUsage.session_id || ctxUsage.session_id === sessionID)) {
      if (!model && ctxUsage.default_model_id) model = String(ctxUsage.default_model_id).trim();
      sessionModelId = (ctxUsage.session_model_id || '').trim();
      sessionModelName = sessionModelId ? (ctxUsage.model || sessionModelId) : '';
      if (!sessionModelId) {
        if (!model && ctxUsage.model_id) model = String(ctxUsage.model_id).trim();
        if (!modelName && ctxUsage.model && (!model || !ctxUsage.model_id || model === String(ctxUsage.model_id).trim())) {
          modelName = String(ctxUsage.model).trim();
        }
      }
      refreshThinkingSpec();
      renderModelBtn();
      syncActionWorkTime();
    }
    const pct = ctxUsage ? Math.max(0, Number(ctxUsage.percent) || 0) : 0;
    ctxFill.style.width = Math.min(100, pct) + '%'; // 条宽封顶 100%，数字照实显示
    ctxPct.textContent = ctxUsage ? pct.toFixed(1) + '%' : '—';
    ctxMeter.classList.toggle('warn', pct >= 70 && pct < 90);
    ctxMeter.classList.toggle('danger', pct >= 90);
    ctxMeter.classList.toggle('compressed', !!(ctxUsage && ctxUsage.compressed));
    ctxMeter.title = '上下文使用：' + fmtTokens(ctxUsage && ctxUsage.used) + ' / ' +
      fmtTokens(ctxUsage && ctxUsage.budget) + ' tokens（' + pct.toFixed(1) + '%，达 100% 自动摘要压缩）';
    if (composerCtxRing) {
      const hasUsage = !!(ctxUsage && (Number(ctxUsage.used) > 0 || pct > 0));
      const ringPct = hasUsage ? Math.min(100, pct >= 100 ? 100 : Math.max(0.8, pct)) : 0;
      composerCtxRing.hidden = !hasUsage;
      composerCtxRing.classList.toggle('warn', pct >= 70 && pct < 90);
      composerCtxRing.classList.toggle('danger', pct >= 90);
      composerCtxRing.classList.toggle('full', pct >= 100);
      composerCtxRing.classList.toggle('compressed', !!(ctxUsage && ctxUsage.compressed));
      composerCtxRing.style.setProperty('--ctx-ring-pct', String(ringPct));
      if (hasUsage) syncComposerCtxRingLayout();
    }
    if (!ctxPop.classList.contains('hidden')) renderCtxPop();
  }

  function renderCtxPop() {
    const title = h('div', { class: 'ctx-title' }, '上下文使用情况');
    if (!ctxUsage) return render([title, h('div', { class: 'ctx-tip' }, '暂无数据（当前没有活动会话）。')], ctxPop);
    const d = ctxUsage;
    const pct = Math.max(0, Number(d.percent) || 0);
    const summarized = Number(d.summarized) || 0;
    const hit = Number(d.cache_hit) || 0;
    const miss = Number(d.cache_miss) || 0;
    const hitRate = (hit + miss) > 0 ? (hit / (hit + miss) * 100).toFixed(1) + '%' : '—';
    const rows = [
      ['模型名称', d.model || d.model_id || '—'],
      ['上下文长度', d.window ? fmtTokens(d.window) + ' tokens' : '—'],
      ['压缩预算', d.budget ? fmtTokens(d.budget) + ' tokens' : '—'],
      ['已使用总 tokens', fmtTokens(d.total_tokens) + ' tokens'],
      ['缓存命中', fmtTokens(hit) + ' tokens'],
      ['缓存未命中', fmtTokens(miss) + ' tokens'],
      ['平均缓存命中率', hitRate],
    ];
    const level = pct >= 90 ? ' danger' : pct >= 70 ? ' warn' : '';
    const busy = d.over_budget && !d.compressed;
    render(h(preact.Fragment, null, title,
      rows.map(([label, value]) => h('div', { key: label, class: 'ctx-row' },
        h('span', { class: 'k' }, label), h('span', { class: 'v', title: value }, value))),
      busy && h('div', { class: 'ctx-tip danger' }, '已越过压缩线，正在压缩上下文…'),
      !!d.compressed && h('div', { class: 'ctx-tip' + level }, '已压缩：前 ' + summarized +
        ' 条历史被压成摘要送入模型，完整历史仍保留在会话里（可正常回看）。'),
      !busy && ctxCompressBox()), ctxPop);
  }

  // 「立即压缩上下文」：不等占比涨到 100% 被动手压，用户可现在就让出窗口。
  // 走的是与自动压缩完全相同的一条摘要路径（同保留段预算、同样不动完整历史），
  // 差别只在触发时机；压缩后「本会话读过哪些文件」的登记会一并作废。
  // 上一次手动压缩的结果。必须存成状态而不是只写进 DOM：
  // 压缩成功后会主动拉一次占用，回包会重绘整个面板，只写进节点的话那句结果
  // 会在几十毫秒内被默认文案冲掉 —— 用户点了按钮却看不到国果。
  // 记住它属于哪条会话：切到别的会话时不该把上一条的压缩结果带过去。
  let ctxManualNote = '', ctxManualNoteFor = '';

  function ctxCompressBox() {
    const message = (ctxManualNoteFor === sessionID && ctxManualNote) || '占比到 100% 时会自动压缩；也可以现在手动腾出窗口。';
    return h('div', { key: sessionID, class: 'ctx-act' },
      h('button', { type: 'button', class: 'ctx-compress', title: '把较早的历史并入摘要，最近几轮保留原文；会调用一次模型生成摘要',
        onClick: e => compressContextNow(e.currentTarget, e.currentTarget.nextElementSibling) }, '立即压缩上下文'),
      h('div', { class: 'ctx-act-hint' }, message));
  }

  async function compressContextNow(btn, hint) {
    btn.disabled = true;
    btn.textContent = '压缩中…';
    const owner = sessionID;
    try {
      const r = await fetch('/api/context/compress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionID })
      });
      const d = await r.json().catch(function () { return {}; });
      if (r.ok && d.ok) {
        const saved = Math.max(0, (Number(d.before) || 0) - (Number(d.after) || 0));
        ctxManualNote = '已并入 ' + (Number(d.added) || 0) + ' 条历史：' +
          fmtTokens(d.before) + ' → ' + fmtTokens(d.after) + ' tokens（省 ' + fmtTokens(saved) + '）。';
        ctxManualNoteFor = owner;
        showBanner('上下文已压缩：' + ctxManualNote, 'info');
        wsSend({ type: 'context', session_id: sessionID }); // 拉最新占用，进度条要跟着降下来
      } else {
        // 409（任务在跑 / 没有较早历史）与 502（摘要失败）都照实说明原因
        ctxManualNote = (d && d.error) || ('压缩未完成（HTTP ' + r.status + '）');
        ctxManualNoteFor = owner;
        hint.textContent = ctxManualNote;
      }
    } catch (e) {
      ctxManualNote = '压缩请求失败：' + (e.message || '服务不可达');
      ctxManualNoteFor = owner;
      hint.textContent = ctxManualNote;
    } finally {
      btn.disabled = false;
      btn.textContent = '立即压缩上下文';
    }
  }

  ctxMeter.addEventListener('click', function (e) {
    e.stopPropagation(); // 别让下面的 document 收起逻辑立刻又关掉
    if (ctxPop.classList.contains('hidden')) {
      wsSend({ type: 'context', session_id: sessionID }); // 打开即拉最新占用
      renderCtxPop();
      ctxPop.classList.remove('hidden');
    } else {
      ctxPop.classList.add('hidden');
    }
  });
  document.addEventListener('click', function (e) {
    if (ctxPop.classList.contains('hidden')) return;
    if (ctxPop.contains(e.target) || ctxMeter.contains(e.target)) return;
    ctxPop.classList.add('hidden'); // 点击别处收起
  });
  renderCtxUsage(null);

  // 模型尚未开始输出时的等待提示（首字用户消息、工具返回后再次等待模型时都会显示）。
  function showThinking() {
    if (thinkingEl) return;
    thinkingEl = document.createElement('div');
    thinkingEl.className = 'msg-thinking';
    thinkingEl.textContent = '等待模型响应';
    ensureCol().appendChild(thinkingEl);
    scrollBottom();
  }
  function removeThinking() {
    if (thinkingEl) { thinkingEl.remove(); thinkingEl = null; }
  }
  // 思考过程折叠块（浅色、缩进、可展开；思考期间保持展开，正文出现后才折叠）
  function ensureReason() {
    if (!reasonEl) {
      reasonEl = document.createElement('details');
      reasonEl.className = 'msg-reasoning';
      render(h(Reasoning, { text: reasonBuffer, expanded: true }), reasonEl);
      const body = reasonEl.querySelector('.reason-body');
      // 贴底跟随：只有「用户主动滚动」才停（wheel/触摸/按住），滚回底部自动恢复。
      // 不能用 scroll 事件置位 —— 限高生效、内容增长等布局变化也会触发 scroll，
      // 那样一超过 10 行就会误判成「用户上翻」，从此不再自动滚动（历史 BUG）。
      body.addEventListener('wheel', function () { reasonPinned = true; }, { passive: true });
      body.addEventListener('touchmove', function () { reasonPinned = true; }, { passive: true });
      body.addEventListener('mousedown', function () { reasonPinned = true; });
      body.addEventListener('scroll', function () {
        if (body.scrollHeight - body.scrollTop - body.clientHeight <= 24) reasonPinned = false;
      }, { passive: true });
      ensureCol().appendChild(reasonEl);
      reasonPinned = false;
    }
    return reasonEl.querySelector('.reason-body');
  }
  function appendReason(delta) {
    reasonBuffer += delta;
    const body = ensureReason();
    render(h(Reasoning, { text: reasonBuffer, expanded: true }), reasonEl);
    // 限高后必须让「页内页」自己贴底，否则新内容都在视口下方，看起来像卡住不动。
    if (!reasonPinned) body.scrollTop = body.scrollHeight;
    scrollBottom();
  }
  // 统计字符串行数（按 \n；最后一行无换行也算 1 行）。
  function countLines(s) {
    if (!s) return 0;
    let n = 1;
    for (let i = 0; i < s.length; i++) if (s[i] === '\n') n++;
    return n;
  }
  // 思考阶段结束（正文或工具调用开始输出）后折叠思考过程。
  // 只折叠一次：折叠后 reasonEl 置空，后续调用为 no-op，因此不会覆盖用户手动展开的结果。
  function foldReason() {
    if (reasonEl) {
      render(h(Reasoning, { text: reasonBuffer, expanded: false }), reasonEl);
      reasonEl = null;
    }
    reasonBuffer = '';
    reasonPinned = false;
  }
  // 解码失败时显示转义后的图形源码，避免只留下破图标。
  messagesEl.addEventListener('error', function (ev) {
    const image = ev.target;
    if (!image.matches?.('img.md-svg') || !image.src.startsWith('data:image/svg+xml;charset=utf-8,')) return;
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1));
    pre.appendChild(code);
    image.closest('.md-figure')?.replaceWith(pre);
  }, true);
  // ---------- 项目 / 会话侧栏（SQLite 持久化）----------
  // 术语统一：左栏分组叫「项目」（键 = 会话的 workspace），分组内的条目叫「会话」。
  const sessionListEl = document.getElementById('session-list');
  const projectPathTooltip = document.getElementById('project-path-tooltip');
  let sessionsCache = []; // 最近一次 sessions 事件/列表（全部项目）

  function hideProjectPath() { projectPathTooltip.hidden = true; }

  function showProjectPath(anchor, workspace) {
    projectPathTooltip.textContent = workspace || '未选择项目目录';
    projectPathTooltip.hidden = false;
    const bounds = anchor.getBoundingClientRect();
    const right = document.documentElement.clientWidth - projectPathTooltip.offsetWidth - 8;
    const height = projectPathTooltip.offsetHeight;
    const below = bounds.bottom + 6;
    projectPathTooltip.style.left = Math.max(8, Math.min(bounds.left, right)) + 'px';
    projectPathTooltip.style.top = (below + height <= window.innerHeight - 8 ? below : Math.max(8, bounds.top - height - 6)) + 'px';
  }

  document.addEventListener('scroll', hideProjectPath, { capture: true, passive: true });
  window.addEventListener('resize', hideProjectPath);

  // 项目名显示：优先用**项目自定义显示名**（workspace_names 表，随 /api/sessions 的
  // workspace_name 下发）；没设过则取路径最后一段；空串（未选择项目）显示「新项目」。
  // 注意：显示名只是标签，真实工作区键（ws）永远不变。
  function wsDisplayName(ws, name) {
    if (name) return name;
    if (!ws) return '新项目';
    const parts = String(ws).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || ws;
  }
  // 从最近一次会话列表里取某项目的显示名（没取到返回空串，交给 wsDisplayName 回落）
  function wsNameOf(ws) {
    const k = ws || '';
    const hit = sessionsCache.find(function (s) { return (s.workspace || '') === k; });
    return (hit && hit.workspace_name) || '';
  }

  // 通用内联菜单（三点按钮旁弹出，无浏览器弹窗）；点击外部自动关闭
  let openMenu = null;
  function closeInlineMenu() {
    if (openMenu) { openMenu.remove(); openMenu = null; }
  }
  document.addEventListener('mousedown', function (e) {
    if (openMenu && !openMenu.contains(e.target)) closeInlineMenu();
  });
  // anchor: 触发元素（按钮/行）；items: [{label, danger, fn}]
  class MenuAction extends Component {
    render({ it }, { confirmed }) {
      return h('button', { type: 'button', class: it.danger ? 'danger' : '',
        onClick: () => {
          if (it.confirmDelete && !confirmed) return this.setState({ confirmed: true });
          closeInlineMenu();
          it.fn();
        } }, confirmed ? '确认删除' : it.label);
    }
  }

  function showInlineMenu(anchor, items) {
    closeInlineMenu();
    const menu = document.createElement('div');
    menu.className = 'inline-menu';
    render(items.map(it => h(MenuAction, { key: it.label, it })), menu);
    anchor.closest('#app, body').appendChild(menu);
    // 定位到锚点右上角
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(6, r.right - menu.offsetWidth) + 'px';
    menu.style.top = (r.bottom + 4) + 'px';
    openMenu = menu;
  }

  // SVG 图标工厂（三点菜单等，替代字符 ⋯ 避免字体渲染不一致）
  function svgIcon(d, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', size || 14);
    svg.setAttribute('height', size || 14);
    svg.setAttribute('fill', 'currentColor');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  }
  const ICON_DOTS = 'M5 12h.01M12 12h.01M19 12h.01'; // 三点（stroke 版本见调用处）

  // 渲染侧栏：项目 = 按工作区分组；项目行 = 折叠箭头 + 项目名 + ＋（新建会话）+ ⋯（项目操作）
  const wsFolded = {}; // workspace → 是否折叠（内存态，刷新重置）


  function SidebarIcon({ path, size, dots }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', 'stroke-width': dots ? 2.4 : 2, 'stroke-linejoin': 'round',
      'stroke-linecap': 'round', 'aria-hidden': 'true' }, h('path', { d: path }));
  }

  class RenameField extends Component {
    componentDidMount() {
      this.base.focus();
      this.base.select();
    }
    finish(cancel) {
      if (this.done) return;
      this.done = true;
      const value = this.base.value.trim();
      this.props.onClose();
      if (!cancel && value && value !== this.props.value) this.props.save(value);
    }
    render({ value }) {
      return h('input', { type: 'text', class: 'wb-rename', defaultValue: value, 'aria-label': '重命名',
        onClick: e => e.stopPropagation(), onBlur: () => this.finish(false),
        onKeyDown: e => {
          e.stopPropagation();
          if (e.isComposing) return;
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault();
            this.finish(e.key === 'Escape');
          }
        } });
    }
  }

  function SidebarButton({ title, onClick, children, dots, folded }) {
    return h('button', { type: 'button', title, 'aria-label': title,
      class: dots ? 'dots-btn' : 'label-btn' + (folded == null ? '' : ' fold-btn' + (folded ? ' folded' : '')),
      'aria-expanded': folded == null ? null : String(!folded),
      onClick: e => { e.stopPropagation(); onClick(e.currentTarget); } },
      dots ? h(SidebarIcon, { path: ICON_DOTS, size: 14, dots: true }) : children);
  }

  const ICON_PIN = 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z';

  function PinIcon({ pinned, size }) {
    return h('svg', { width: size || 13, height: size || 13, viewBox: '0 0 24 24',
      fill: pinned ? 'currentColor' : 'none', 'fill-opacity': pinned ? '0.22' : null,
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linejoin': 'round',
      'stroke-linecap': 'round', 'aria-hidden': 'true' }, h('path', { d: ICON_PIN }));
  }

  function PinButton({ pinned, title, onClick }) {
    return h('button', { type: 'button', title, 'aria-label': title, 'aria-pressed': String(!!pinned),
      class: 'pin-btn' + (pinned ? ' pinned' : ''),
      onClick: e => { e.stopPropagation(); onClick(e.currentTarget); } },
      h(PinIcon, { pinned, size: 12 }));
  }

  async function toggleSessionPin(s) {
    if (!s || !s.id) return;
    const wantPin = !((s.pinned_at || 0) > 0);
    const res = await api('/api/sessions/pinned', { method: 'POST', body: { id: s.id, pinned: wantPin } });
    if (!res.ok) {
      addError((wantPin ? '置顶失败：' : '取消置顶失败：') + (res.data && res.data.error || '服务未响应'));
      return;
    }
    const pinnedAt = res.data?.pinned_at != null ? res.data.pinned_at : (wantPin ? Date.now() : 0);
    sessionsCache = sessionsCache.map(item => item.id === s.id ? Object.assign({}, item, { pinned_at: pinnedAt }) : item);
    renderSessions(sessionsCache);
  }

  async function toggleWorkspacePin(ws, wantPin) {
    const target = ws || '';
    const res = await api('/api/workspaces/pinned', { method: 'POST', body: { workspace: target, pinned: wantPin } });
    if (!res.ok) {
      addError((wantPin ? '置顶项目失败：' : '取消置顶失败：') + (res.data && res.data.error || '服务未响应'));
      return;
    }
    const pinnedAt = res.data?.pinned_at != null ? res.data.pinned_at : (wantPin ? Date.now() : 0);
    sessionsCache = sessionsCache.map(item => (item.workspace || '') === target
      ? Object.assign({}, item, { workspace_pinned_at: pinnedAt }) : item);
    renderSessions(sessionsCache);
  }

  class SessionRow extends Component {
    render({ session: s }, { editing }) {
      const active = s.id === sessionID;
      const running = runningSessions.has(s.id);
      const pinned = (s.pinned_at || 0) > 0;
      const title = s.title || '未命名会话';
      const open = () => {
        if (s.id === sessionID) return;
        loadSession(s.id); // 运行中也允许切换
      };
      const menu = anchor => showInlineMenu(anchor, [
        { label: pinned ? '取消置顶' : '置顶', fn: () => toggleSessionPin(s) },
        { label: '重命名', fn: () => this.setState({ editing: true }) },
        { label: '归档', fn: () => archiveSession(s) },
        { label: '永久删除', danger: true, confirmDelete: true, fn: () => deleteSession(s) }
      ]);
      return h('li', { class: 'session-item' + (active ? ' active' : '') + (running ? ' running' : '') + (pinned ? ' pinned' : ''),
        'data-id': s.id, tabIndex: 0, title: title + '（' + (s.message_count || 0) + ' 条消息）',
        'aria-current': active ? 'true' : null, onClick: open,
        onKeyDown: e => {
          if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          open();
        } },
        running && h('span', { class: 'session-spin', title: '正在运行' }),
        editing ? h(RenameField, { value: s.title || '', onClose: () => this.setState({ editing: false }),
          save: title => renameEntry('/api/sessions', { id: s.id, title }) }) : title,
        !editing && h(PinButton, { pinned, title: pinned ? '取消置顶' : '置顶', onClick: () => toggleSessionPin(s) }),
        !editing && h(SidebarButton, { dots: true, title: '会话操作', onClick: menu }));
    }
  }

  function blankSession(s) {
    return s.title === '新会话' && s.message_count === 0 && !s.worked_ms && !s.model_id &&
      !s.archived_at && !s.pinned_at && !runningSessions.has(s.id);
  }

  class ProjectGroup extends Component {
    render({ ws, list }, { editing, expanded }) {
      const blanks = list.filter(blankSession);
      const keep = blanks.find(s => s.id === sessionID) || blanks[0];
      const visible = expanded || blanks.length < 2 ? list : list.filter(s => s === keep || !blankSession(s));
      const groupName = wsDisplayName(ws, list[0].workspace_name);
      const wsPinned = list.some(s => (s.workspace_pinned_at || 0) > 0);
      const folded = !!wsFolded[ws];
      const toggle = () => {
        wsFolded[ws] = !folded;
        renderSessions(sessionsCache);
      };
      const menu = anchor => {
        const items = [
          { label: wsPinned ? '取消置顶' : '置顶项目', fn: () => toggleWorkspacePin(ws, !wsPinned) },
          { label: '重命名', fn: () => this.setState({ editing: true }) }
        ];
        if (list[0].workspace_name) items.push({ label: '恢复默认名', fn: () => clearWorkspaceName(ws) });
        items.push({ label: '归档', fn: () => archiveWorkspace(ws) });
        items.push({ label: '删除项目', danger: true, confirmDelete: true, fn: () => deleteWorkspace(ws) });
        showInlineMenu(anchor, items);
      };
      return h('li', { class: 'ws-group' + (wsPinned ? ' pinned' : '') },
        h('div', { class: 'ws-group-head' },
          h(SidebarButton, { title: '折叠/展开', folded, onClick: toggle },
            h(SidebarIcon, { size: 12, path: 'M6 9l6 6 6-6' })),
          h('span', { class: 'ws-folder' }, h(SidebarIcon, { size: 14,
            path: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' })),
          editing ? h(RenameField, { value: groupName, onClose: () => this.setState({ editing: false }),
            save: new_name => renameEntry('/api/workspaces', { workspace: ws, new_name }) }) :
            h('span', { class: 'ws-name', onClick: toggle, onPointerLeave: hideProjectPath,
              onPointerEnter: event => {
                if (event.pointerType !== 'touch') showProjectPath(event.currentTarget, ws);
              } }, groupName),
          !editing && h(PinButton, { pinned: wsPinned, title: wsPinned ? '取消置顶' : '置顶项目',
            onClick: () => toggleWorkspacePin(ws, !wsPinned) }),
          h(SidebarButton, { title: '在此项目新建会话', onClick: () => newSessionInWorkspace(ws) }, '＋'),
          h(SidebarButton, { title: '项目操作', dots: true, onClick: menu })),
        !folded && h('ul', { class: 'session-list' }, visible.map(s => h(SessionRow, { key: s.id, session: s })),
          blanks.length > 1 && h('li', { class: 'blank-history' },
            h('button', { type: 'button', class: 'label-btn', 'aria-expanded': String(!!expanded),
              onClick: () => this.setState({ expanded: !expanded }) },
              expanded ? '收起其他空会话' : '其他空会话（' + (blanks.length - 1) + '）'))));
    }
  }

  function renderPinnedSection(items) {
    const box = document.getElementById('pinned-section');
    if (!box) return;
    const pinned = (items || []).filter(s => (s.pinned_at || 0) > 0 && !s.archived_at)
      .sort((a, b) => (b.pinned_at || 0) - (a.pinned_at || 0));
    box.hidden = pinned.length === 0;
    if (!pinned.length) {
      render(null, box);
      return;
    }
    render(h('div', { class: 'wb-pinned-wrap' },
      h('div', { class: 'wb-pinned-head' },
        h(PinIcon, { pinned: true, size: 12 }),
        h('span', null, '已置顶'),
        h('span', { class: 'wb-pinned-count' }, pinned.length)),
      h('ul', { class: 'wb-pinned-list' }, pinned.map(s => {
        const active = s.id === sessionID;
        const running = runningSessions.has(s.id);
        const title = s.title || '未命名会话';
        const projectName = wsDisplayName(s.workspace || '', s.workspace_name);
        const open = () => {
          if (s.id === sessionID) return;
          loadSession(s.id);
        };
        return h('li', {
          key: s.id,
          class: 'wb-pinned-item' + (active ? ' active' : '') + (running ? ' running' : ''),
          'data-id': s.id,
          tabIndex: 0,
          title: title + ' · ' + projectName,
          'aria-current': active ? 'true' : null,
          onClick: open,
          onKeyDown: e => {
            if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
            e.preventDefault();
            open();
          }
        },
        running && h('span', { class: 'session-spin', title: '正在运行' }),
        h('span', { class: 'wb-pinned-title' }, title),
        projectName && h('span', { class: 'wb-pinned-ws' }, projectName),
        h(PinButton, { pinned: true, title: '取消置顶', onClick: () => toggleSessionPin(s) }));
      }))), box);
  }

  function renderSessions(items) {
    hideProjectPath();
    sessionsCache = items || [];
    renderPinnedSection(sessionsCache);
    const groups = new Map();
    for (const session of sessionsCache) {
      const ws = session.workspace || '';
      if (!groups.has(ws)) groups.set(ws, []);
      groups.get(ws).push(session);
    }
    const orderedGroups = Array.from(groups, ([ws, list]) => {
      const sorted = list.slice().sort((a, b) => {
        const ap = (a.pinned_at || 0) > 0 ? 1 : 0;
        const bp = (b.pinned_at || 0) > 0 ? 1 : 0;
        if (ap !== bp) return bp - ap;
        if (ap && (b.pinned_at || 0) !== (a.pinned_at || 0)) return (b.pinned_at || 0) - (a.pinned_at || 0);
        return 0;
      });
      const wsPinnedAt = sorted.reduce((max, s) => Math.max(max, s.workspace_pinned_at || 0), 0);
      return { ws, list: sorted, wsPinnedAt };
    }).sort((a, b) => {
      const ap = a.wsPinnedAt > 0 ? 1 : 0;
      const bp = b.wsPinnedAt > 0 ? 1 : 0;
      if (ap !== bp) return bp - ap;
      if (ap && b.wsPinnedAt !== a.wsPinnedAt) return b.wsPinnedAt - a.wsPinnedAt;
      return 0;
    });
    render(orderedGroups.length ? orderedGroups.map(g => h(ProjectGroup, { key: g.ws, ws: g.ws, list: g.list })) :
      h('li', { class: 'session-empty', style: { cursor: 'default' } }, '暂无项目'), sessionListEl);
    queueWorkbenchView();
  }

  function syncRunBadges() {
    renderSessions(sessionsCache);
  }

  // 在指定工作区新建会话：该工作区成为当前工作区（发消息时挂在它下面）
  function newSessionInWorkspace(ws) {
    if (anyRunning()) return;
    if (ws !== workspaceRoot) {
      // 先切换工作区，再新建会话（服务端 Create 挂当前工作区）。
      // ⚠️ 必须看 res.ok：目录已被删除时服务端会拒绝，若照样往下走，
      // 新会话会带着**没切换成功**的旧工作区落进上一个项目下（静默错位）。
      setWorkspace(ws, undefined, false).then(function (res) {
        if (!res.ok) {
          addError(res.error || ('无法切换到该项目的目录：' + ws));
          loadSessionList2(); // workspaceRoot 回滚成服务端真实状态
          return;
        }
        doNewSession(ws);
      });
    } else {
      doNewSession(ws);
    }
  }
  function doNewSession(target = workspaceRoot) {
    if (sending || workspaceChanging || sessionChanging) { addInfo('正在发送或切换，请稍候'); return; }
    const blanks = sessionsCache.filter(s => (s.workspace || '') === target && blankSession(s));
    if (blanks.some(s => s.id === sessionID) && !messagesEl.querySelector('.msg-user, .msg-assistant')) {
      input.focus();
      return;
    }
    const existing = blanks.find(s => s.id !== sessionID);
    if (existing) {
      loadSession(existing.id);
      return;
    }
    if (!wsSend({ type: 'new_session', title: '', workspace: target })) return;
    composerEpoch++;
    sessionChanging = true;
    clearViewState(); // 新会话：连 lastUserText 一起清
    sessionID = ''; // 等服务端 session 事件回填
    sessionModelId = '';
    sessionModelName = '';
    refreshThinkingSpec();
    renderModelBtn();
    syncComposerMode(); // 新会话为空：输入卡片回到居中
  }

  // 侧栏「新建项目」：先弹窗选好 工作区 / 项目名 / 默认权限，确认后才真正创建。
  // （不再一键直建 —— 直接点一下就建好会跳过所有项目级设置。）
  document.getElementById('new-chat-btn').addEventListener('click', function () {
    if (anyRunning()) return;
    openNewProjectDialog();
  });

  // ---------- 新建项目弹窗 ----------
  let npOverlay = null;   // 弹窗 DOM（只建一次，复用）
  let npWs = '';          // 已选工作区（'' = 不挂目录的临时项目）
  let npPerm = 'ask';     // 弹窗里选中的默认权限
  let npPermInit = 'ask'; // 打开弹窗时服务端的权限值（没改就不提交）
  let npPermTouched = false; // 用户是否已手动选过权限（回显晚到时不覆盖）
  function npEl(id) { return npOverlay.querySelector('#' + id); }

  let npCreating = false;
  function openNewProjectDialog() {
    if (npCreating) return;
    if (!npOverlay) buildNewProjectDialog();
    // 每次打开都复位：不挂目录 + 空项目名；权限回显服务端当前值（打开时拉取）
    npWs = '';
    npPermTouched = false;
    npEl('np-name').value = '';
    npEl('np-create').disabled = false;
    setNpError('');
    renderNpWs();
    fetch('/api/perm').then(function (r) { return r.json(); })
      .then(function (d) { npPermInit = d.mode || 'ask'; })
      .catch(function () { npPermInit = 'ask'; })
      .then(function () {
        if (!npPermTouched) { npPerm = npPermInit; renderNpPerm(); }
      });
    npOverlay.classList.remove('leaving', 'hidden');
    setTimeout(function () { npEl('np-name').focus(); }, 60);
  }

  function buildNewProjectDialog() {
    npOverlay = document.createElement('div');
    npOverlay.id = 'newproj-overlay';
    npOverlay.className = 'overlay hidden';
    CFGApp.mountDialog(npOverlay, 'newproj');
    document.body.appendChild(npOverlay);

    // 选工作区：与左上角工作区标签同一套入口（Windows 系统对话框 / 其他平台内置选择器），
    // 区别是这里只把路径记在弹窗里，确认创建时才真正切换。
    npEl('np-ws-pick').addEventListener('click', function () {
      fetch('/api/pick_folder', { method: 'POST' })
        .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
        .then(function (res) {
          if (res.status !== 200) { openBuiltinPicker('', 'dir', setNpWs); return; }
          if (res.data.builtin) {
            openBuiltinPicker(res.data.start_path || '', 'dir', setNpWs);
          } else if (res.data.ok && res.data.path) {
            setNpWs(res.data.path); // Windows 资源管理器对话框选中
          }
          // res.data.ok === false：用户在系统对话框点了取消，无需任何动作
        })
        .catch(function () { openBuiltinPicker('', 'dir', setNpWs); });
    });
    npEl('np-ws-clear').addEventListener('click', function () { setNpWs(''); });
    npEl('np-perm-seg').querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () { npPermTouched = true; npPerm = b.dataset.perm; renderNpPerm(); });
    });
    npEl('np-cancel').addEventListener('click', function () { hideWithAnim(npOverlay); });
    npEl('np-create').addEventListener('click', confirmNewProject);
    // 点遮罩关闭 / 弹窗内 Esc 关闭 / 项目名里 Enter 直接创建
    npOverlay.addEventListener('mousedown', function (e) { if (e.target === npOverlay) hideWithAnim(npOverlay); });
    npOverlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') hideWithAnim(npOverlay);
    });
    npEl('np-name').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); confirmNewProject(); }
    });
  }

  function setNpWs(p) {
    npWs = p || '';
    setNpError('');
    renderNpWs();
  }
  function renderNpWs() {
    const el = npEl('np-ws-path');
    if (npWs) {
      el.textContent = npWs;
      el.title = npWs;
      el.classList.remove('empty');
    } else {
      el.textContent = '未选择（不挂目录的临时项目）';
      el.title = '';
      el.classList.add('empty');
    }
    npEl('np-ws-clear').hidden = !npWs;
  }
  function renderNpPerm() {
    npEl('np-perm-seg').querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.perm === npPerm);
    });
  }
  function setNpError(msg) { npEl('np-error').textContent = msg || ''; }

  async function confirmNewProject() {
    const button = npEl('np-create');
    if (button.disabled || npCreating) return;
    if (!wsReady) return setNpError('未连接到服务，请稍后重试');
    if (pendingUploads || sending || workspaceChanging || sessionChanging) {
      return setNpError('文件上传、发送或切换尚未完成，请稍候');
    }
    const name = npEl('np-name').value.trim();
    const mode = npPerm;
    const changeMode = npPermTouched && mode !== npPermInit;
    npCreating = true;
    button.disabled = true;
    setNpError('');
    try {
      const res = await setWorkspace(npWs, name);
      if (!res.ok) return setNpError(res.error || '创建项目失败');
      if (!res.sessionID) return setNpError('服务端未返回新会话，请刷新页面');
      hideWithAnim(npOverlay);
      loadSessionList();
      if (wsReady) loadSession(res.sessionID);
      else showBanner('项目已创建，重新连接后请从侧栏打开。', 'info');
      if (changeMode) {
        const result = await api('/api/perm', { method: 'POST', body: { mode } });
        if (result.ok) window.CodeForgePerm?.refresh();
        else showBanner('项目已创建，默认权限设置失败。', 'error');
      }
    } finally {
      npCreating = false;
      button.disabled = false;
    }
  }

  // ---------- Termux 工具安装建议弹窗（安卓平台） ----------
  // 服务端在 GET /api/termux/tools 报告「Termux 且未安装 termux-tools」时弹出：
  // 点「安装」→ 后台 pkg install → 按钮变「安装中…」→ 轮询到装好变「已安装 ✓」。
  // 左上角「跳过」只关本次；右上角「不再提示」写 localStorage 永久关闭。
  let thOverlay = null;       // 弹窗 DOM（只建一次）
  let thTimer = null;         // 安装中轮询定时器（关弹窗时必须清掉）
  let thInstalling = false;   // 是否处于安装中（重开弹窗时恢复轮询）
  const TH_NEVER_KEY = 'cf_termux_tools_hint'; // localStorage：不再提示

  function maybeShowTermuxHint() {
    fetch('/api/termux/tools').then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.termux || d.installed || d.installing) return;
        if (localStorage.getItem(TH_NEVER_KEY) === 'never') return;
        openTermuxHint();
      })
      .catch(function () {}); // 探测失败静默：弹窗只是建议，不该打扰
  }

  function thEl(id) { return thOverlay.querySelector('#' + id); }

  function openTermuxHint() {
    if (!thOverlay) buildTermuxHint();
    thEl('th-error').textContent = '';
    renderThInstall('安装');
    thOverlay.classList.remove('leaving', 'hidden');
    if (thInstalling) startThPolling(); // 关弹窗期间装完了/装挂了：重开时立即同步
  }

  function buildTermuxHint() {
    thOverlay = document.createElement('div');
    thOverlay.id = 'termux-overlay';
    thOverlay.className = 'overlay hidden';
    CFGApp.mountDialog(thOverlay, 'termux');
    document.body.appendChild(thOverlay);

    thEl('th-skip').addEventListener('click', function () { closeTermuxHint(); });
    thEl('th-never').addEventListener('click', function () {
      localStorage.setItem(TH_NEVER_KEY, 'never');
      closeTermuxHint();
    });
    thEl('th-install').addEventListener('click', requestTermuxInstall);
    // 点遮罩 = 跳过（本次不再打扰），Esc 同效
    thOverlay.addEventListener('mousedown', function (e) { if (e.target === thOverlay) closeTermuxHint(); });
    thOverlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeTermuxHint(); });
  }

  function renderThInstall(text, disabled) {
    const btn = thEl('th-install');
    btn.textContent = text;
    btn.disabled = !!disabled;
  }

  function requestTermuxInstall() {
    thEl('th-error').textContent = '';
    renderThInstall('安装中…', true);
    fetch('/api/termux/tools', { method: 'POST' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok) {
          thFail(res.data.error || '无法启动安装');
          return;
        }
        if (res.data.installed) { thDone(); return; }
        thInstalling = true;
        startThPolling();
      })
      .catch(function () { thFail('无法连接服务端，请重试'); });
  }

  // 轮询安装状态：装好 →「已安装 ✓」并自动关窗；失败 → 显示错误并允许重试。
  // 服务端兜底超时 10 分钟，这里 15 分钟不再继续（按失败收场）。
  function startThPolling() {
    if (thTimer) return;
    const started = Date.now();
    thTimer = setInterval(function () {
      fetch('/api/termux/tools').then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.installed) { thDone(); return; }
          if (!d.installing || Date.now() - started > 15 * 60 * 1000) {
            thFail(d.error || '安装失败，请稍后重试');
          }
        })
        .catch(function () {}); // 单次轮询失败不打断，下个周期再试
    }, 2000);
  }

  function stopThPolling() {
    if (thTimer) { clearInterval(thTimer); thTimer = null; }
  }

  function thDone() {
    thInstalling = false;
    stopThPolling();
    renderThInstall('已安装 ✓', true);
    setTimeout(closeTermuxHint, 1200); // 让用户看到结果再自动收起
  }

  function thFail(msg) {
    thInstalling = false;
    stopThPolling();
    renderThInstall('重试安装');
    thEl('th-error').textContent = msg;
  }

  function closeTermuxHint() {
    stopThPolling();
    hideWithAnim(thOverlay);
  }

  // 页面就绪后稍作延迟再探测：避免与首屏渲染 / 会话回放抢资源
  setTimeout(maybeShowTermuxHint, 1200);

  // ---------- 全局搜索弹窗（新建任务上方入口 / Ctrl+K） ----------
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
  let searchOverlay = null;
  let searchReqSeq = 0;
  let searchTimer = null;
  let searchReturnFocus = null;
  const searchState = {
    query: '', type: 'all', includeArchived: true, currentProjectOnly: false,
    loading: false, error: '', results: [], counts: {}, total: 0, truncated: false, activeIdx: 0
  };
  function gsEl(id) { return searchOverlay ? searchOverlay.querySelector('#' + id) : null; }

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

  function HighlightText({ text, query }) {
    return splitHighlightParts(text, query).map((part, i) =>
      part.hit ? h('mark', { key: i }, part.text) : part.text);
  }

  function searchRecentItems() {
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
    return searchState.query.trim() ? searchState.results : searchRecentItems();
  }

  function openSettingsToPage(page) {
    openSettingsBtn.click();
    if (!page || page === 'general') return;
    const navItem = settingsOverlay.querySelector('.nav-item[data-page="' + page + '"]');
    if (navItem) navItem.click();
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
    followTail = false;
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
    const activeQuery = searchState.query.trim();
    closeGlobalSearch(false);
    switch (item.type) {
      case 'session':
        if (!item.session_id) return;
        if (item.session_id === sessionID) {
          input.focus();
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
          pendingSearchJump = { sessionID: item.session_id, seq: item.seq, query: activeQuery };
          loadSession(item.session_id);
        }
        if (item.archived) showBanner('已打开归档任务，如需在侧栏保留可在 设置 → 归档 中恢复。', 'info');
        break;
      case 'project':
        if (item.workspace !== undefined) wsFolded[item.workspace] = false;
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
        if (anyRunning() || sending || workspaceChanging || sessionChanging) {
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
    const q = searchState.query.trim();
    const inp = gsEl('gs-input');
    if (inp && inp.value !== searchState.query) inp.value = searchState.query;
    const clearBtn = gsEl('gs-clear');
    if (clearBtn) clearBtn.hidden = !searchState.query;

    const totalAll = SEARCH_FILTERS.slice(1).reduce((sum, f) => sum + (Number(searchState.counts[f.key]) || 0), 0);
    render(h(preact.Fragment, null,
      SEARCH_FILTERS.map(f => {
        const count = f.key === 'all' ? totalAll : searchState.counts[f.key];
        return h('button', {
          key: f.key, type: 'button',
          class: 'wb-search-chip' + (searchState.type === f.key ? ' active' : ''),
          'data-search-type': f.key,
          onClick: () => {
            if (searchState.type === f.key) return;
            searchState.type = f.key;
            searchState.activeIdx = 0;
            if (searchState.query.trim()) executeGlobalSearch();
            else renderSearchModal();
          }
        }, f.label, q && count != null && h('small', null, count));
      }),
      h('div', { class: 'wb-search-toggles' },
        workspaceRoot && h('button', {
          type: 'button',
          class: 'wb-search-chip' + (searchState.currentProjectOnly ? ' active' : ''),
          onClick: () => {
            searchState.currentProjectOnly = !searchState.currentProjectOnly;
            searchState.counts = {};
            if (searchState.query.trim()) executeGlobalSearch();
            else renderSearchModal();
          }
        }, '仅当前项目'),
        h('button', {
          type: 'button',
          class: 'wb-search-chip' + (searchState.includeArchived ? ' active' : ''),
          onClick: () => {
            searchState.includeArchived = !searchState.includeArchived;
            searchState.counts = {};
            if (searchState.query.trim()) executeGlobalSearch();
            else renderSearchModal();
          }
        }, '含已归档'))), gsEl('gs-filters'));

    const items = visibleSearchItems();
    if (searchState.activeIdx >= items.length) searchState.activeIdx = Math.max(0, items.length - 1);
    const listEl = gsEl('gs-results');
    const countEl = gsEl('gs-count');

    if (!q) {
      render(items.length ? h(preact.Fragment, null,
        h('div', { class: 'wb-search-group-label' }, '最近任务'),
        items.map((item, idx) => h('button', {
          key: item.id, type: 'button', role: 'option',
          class: 'wb-search-row' + (idx === searchState.activeIdx ? ' sel' : ''),
          'aria-selected': String(idx === searchState.activeIdx),
          onClick: () => activateSearchHit(item)
        },
          h('span', { class: 'wb-search-badge type-session' }, '任务'),
          h('div', { class: 'wb-search-row-main' },
            h('div', { class: 'wb-search-row-head' },
              h('span', { class: 'wb-search-row-title' }, item.title),
              item.subtitle && h('span', { class: 'wb-search-row-sub' }, item.subtitle)))))) :
        h('div', { class: 'wb-search-empty' }, '输入关键字搜索全部任务、对话消息、项目、记忆、技能或文件'), listEl);
      if (countEl) countEl.textContent = items.length ? '最近 ' + items.length + ' 个任务' : '';
      return;
    }

    if (searchState.loading && !items.length) {
      render(h('div', { class: 'wb-search-empty' }, '正在搜索…'), listEl);
      if (countEl) countEl.textContent = '搜索中…';
      return;
    }
    if (searchState.error) {
      render(h('div', { class: 'wb-search-empty err' }, searchState.error), listEl);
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
      return h('button', {
        key: item.type + ':' + item.id, type: 'button', role: 'option',
        class: 'wb-search-row' + (idx === searchState.activeIdx ? ' sel' : ''),
        'aria-selected': String(idx === searchState.activeIdx),
        onClick: () => activateSearchHit(item)
      },
        h('span', { class: 'wb-search-badge type-' + item.type }, SEARCH_TYPE_LABELS[item.type] || item.type),
        h('div', { class: 'wb-search-row-main' },
          h('div', { class: 'wb-search-row-head' },
            h('span', { class: 'wb-search-row-title' }, h(HighlightText, { text: item.title, query: q })),
            item.archived && h('span', { class: 'wb-search-arch' }, '已归档'),
            item.type === 'skill' && item.enabled === false && h('span', { class: 'wb-search-arch' }, '已停用'),
            item.subtitle && h('span', { class: 'wb-search-row-sub', title: item.subtitle },
              h(HighlightText, { text: item.subtitle, query: q }))),
          showSnippet && h('div', { class: 'wb-search-snippet' },
            h(HighlightText, { text: item.snippet, query: q }))),
        item.type === 'skill' && h('span', {
          class: 'wb-search-row-action',
          onClick: e => { e.stopPropagation(); activateSearchHit(item, 'settings'); }
        }, '管理'));
    }), listEl);

    if (countEl) {
      countEl.textContent = searchState.truncated
        ? '显示 ' + items.length + ' / 共 ' + searchState.total + ' 条'
        : '共 ' + items.length + ' 条结果';
    }
  }

  async function executeGlobalSearch() {
    const q = searchState.query.trim();
    if (!q) {
      searchReqSeq++;
      searchState.loading = false;
      searchState.error = '';
      searchState.results = [];
      searchState.counts = {};
      searchState.total = 0;
      searchState.truncated = false;
      searchState.activeIdx = 0;
      renderSearchModal();
      return;
    }
    const reqId = ++searchReqSeq;
    searchState.loading = true;
    searchState.error = '';
    renderSearchModal();

    const params = new URLSearchParams({
      q,
      archived: searchState.includeArchived ? 'all' : '0',
      limit: '40'
    });
    if (searchState.type !== 'all') params.set('types', searchState.type);
    if (searchState.currentProjectOnly && workspaceRoot) params.set('workspace', workspaceRoot);

    const res = await api('/api/search?' + params.toString());
    if (reqId !== searchReqSeq) return;
    searchState.loading = false;
    if (!res.ok || !res.data || res.data.ok === false) {
      searchState.error = (res.data && res.data.error) || '搜索失败，请稍后重试';
      searchState.results = [];
      searchState.total = 0;
      searchState.truncated = false;
      renderSearchModal();
      return;
    }
    searchState.results = Array.isArray(res.data.results) ? res.data.results : [];
    const incomingCounts = res.data.counts || {};
    if (searchState.type === 'all') searchState.counts = incomingCounts;
    else searchState.counts = Object.assign({}, searchState.counts, incomingCounts);
    searchState.total = Number(res.data.total) || searchState.results.length;
    searchState.truncated = !!res.data.truncated;
    searchState.activeIdx = 0;
    renderSearchModal();
  }

  function buildSearchDialog() {
    searchOverlay = document.createElement('div');
    searchOverlay.id = 'search-overlay';
    searchOverlay.className = 'overlay hidden';
    CFGApp.mountDialog(searchOverlay, 'search');
    document.body.appendChild(searchOverlay);

    const inp = gsEl('gs-input');
    inp.addEventListener('input', function () {
      searchState.query = inp.value;
      searchState.counts = {};
      searchState.activeIdx = 0;
      clearTimeout(searchTimer);
      if (!searchState.query.trim()) {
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
        searchState.activeIdx = (searchState.activeIdx + 1) % items.length;
        renderSearchModal();
        gsEl('gs-results').querySelector('.wb-search-row.sel')?.scrollIntoView?.({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        if (!items.length) return;
        e.preventDefault();
        searchState.activeIdx = (searchState.activeIdx - 1 + items.length) % items.length;
        renderSearchModal();
        gsEl('gs-results').querySelector('.wb-search-row.sel')?.scrollIntoView?.({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        if (!items.length) return;
        e.preventDefault();
        activateSearchHit(items[searchState.activeIdx] || items[0]);
      }
    });
    gsEl('gs-clear').addEventListener('click', function () {
      searchState.query = '';
      searchState.counts = {};
      clearTimeout(searchTimer);
      executeGlobalSearch();
      inp.focus();
    });
    gsEl('gs-close').addEventListener('click', closeGlobalSearch);
    searchOverlay.addEventListener('mousedown', function (e) {
      if (e.target === searchOverlay) closeGlobalSearch();
    });
    searchOverlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeGlobalSearch();
      }
    });
  }

  function openGlobalSearch() {
    if (!searchOverlay) buildSearchDialog();
    searchReturnFocus = document.activeElement;
    if (searchState.currentProjectOnly && !workspaceRoot) searchState.currentProjectOnly = false;
    searchState.error = '';
    searchState.activeIdx = 0;
    searchOverlay.classList.remove('leaving', 'hidden');
    if (searchState.query.trim()) executeGlobalSearch();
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
        input.focus({ preventScroll: true });
      }
    }
    searchReturnFocus = null;
    return true;
  }

  async function renameEntry(url, body) {
    const res = await api(url, { method: 'PATCH', body });
    if (!res.ok) addError('重命名失败：' + (res.data && res.data.error || '服务未响应'));
    loadSessionList();
    if (url === '/api/workspaces') loadSessionList2();
  }
  // 清除项目自定义显示名 → 回落按工作区路径末段显示（new_name 传空串 = 清除）
  function clearWorkspaceName(ws) {
    fetch('/api/workspaces', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: ws, new_name: '' })
    }).then(function () { loadSessionList(); });
  }
  function archiveSession(s) {
    fetch('/api/sessions', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: s.id, archived: true })
    }).then(function () {
      if (s.id === sessionID) { // 归档的是当前会话：回到空态
        sessionID = '';
        clearViewState();
        syncComposerMode(); // 回到空态：输入卡片回到居中
      }
      loadSessionList();
    });
  }
  function archiveWorkspace(ws) {
    fetch('/api/workspaces', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: ws, archive: true })
    }).then(function () {
      if ((ws || '') === (workspaceRoot || '')) { // 当前工作区整组归档：清空
        sessionID = '';
        clearViewState();
        syncComposerMode(); // 回到空态：输入卡片回到居中
      }
      loadSessionList();
    });
  }
  function deleteSession(s) {
    fetch('/api/sessions?id=' + encodeURIComponent(s.id), { method: 'DELETE' })
      .then(function () {
        if (s.id === sessionID) {
          sessionID = '';
          clearViewState();
          syncComposerMode(); // 回到空态：输入卡片回到居中
        }
        loadSessionList();
      });
  }
  // 删除整个项目（含其全部会话）；若删除的是当前运行项目，清空对话区回到未选择项目
  function deleteWorkspace(ws) {
    if (pendingUploads || sending || workspaceChanging || sessionChanging) {
      addInfo('文件上传、发送或切换尚未完成，请稍候再删除项目');
      return;
    }
    workspaceChanging = true;
    composerEpoch++;
    return fetch('/api/workspaces?workspace=' + encodeURIComponent(ws || ''), { method: 'DELETE' })
      .then(function () {
        if ((ws || '') === (workspaceRoot || '')) {
          workspaceRoot = '';
          sessionID = '';
          clearViewState();
        }
        loadSessionList();
      }).catch(function (err) { addError('删除项目失败：' + err.message); })
      .finally(function () { workspaceChanging = false; });
  }
  // 当前工作区状态（侧栏分组 / 发消息挂靠都用它；入口只剩「新建项目」弹窗与项目组 ＋）
  let workspaceRoot = '';
  // 从服务端回读当前工作区（切换失败后把 workspaceRoot 回滚成真实状态）
  function loadSessionList2() {
    const epoch = composerEpoch;
    return api('/api/workspace').then(function (response) {
      if (!response.ok || epoch !== composerEpoch || workspaceChanging) return;
      workspaceRoot = response.data.root || '';
      queueWorkbenchView();
    });
  }

  // 主动拉一次会话列表（REST 与 WS sessions 事件同构）
  function loadSessionList() {
    fetch('/api/sessions').then(function (r) { return r.json(); })
      .then(function (d) { renderSessions(d.items || []); });
  }

  // 切换会话：请求服务端回放历史。
  // 运行中也允许切换：任务继续在后台跑，只换视图；未落盘片段按会话存在 streams 里
  // 跨视图保留，replayHistory 渲染完历史后自动补上。
  function loadSession(id, refresh) {
    if (!id || (!refresh && id === sessionID)) return;
    if (sending || workspaceChanging || sessionChanging) { addInfo('正在发送或切换，请稍候'); return; }
    if (!wsReady) return;
    if (pendingSearchJump && pendingSearchJump.sessionID !== id) pendingSearchJump = null;
    composerEpoch++;
    sessionChanging = true;
    clearWorkTimer();   // 换会话：计时属于上一轮，别跟着串过去
    // 记账：这一帧 history 是**我请求的**，必须放行（case 'history' 的守卫靠它）。
    awaitingHistoryFor = id;
    // 按钮不在这里刷：syncSendBtn 的形态要看 viewRunning()，而它比的是 sessionID ——
    // 那要等 replayHistory 把它换掉才知道。
    wsSend({ type: 'load_session', session_id: id });
    queueWorkbenchView();
  }

  // awaitingHistoryFor = 「我发过 load_session，正在等的那一帧 history」的会话 id。
  //
  // 为什么需要它：`history` 帧有两类来源 ——
  //   ① 我请求的（load_session 的回包）：**必须放行**，切会话就靠它；
  //   ② 服务端主动推的（编辑重发时 EventEdit 之后补的那一帧）：如果当前视图已经
  //      换成别的会话，无条件重建就会把整屏拽回去，用户点了 B 却看到 A。
  // 光看 ev.session_id 分不出来（①的 session_id 也与当前视图不同，那正是切会话）。
  // 所以要自己记账。
  let awaitingHistoryFor = null;

  // 回放历史消息：服务端 history 事件 → 用渲染原语重建聊天列。
  // 审批条与 spinner 不重建（历史是既成事实）；末条助手回复带操作栏。
  function replayHistory(ev) {
    composerEpoch++;
    sessionChanging = false;
    execFold = null;   // 回放重建视图：重新起一个折叠块
    // 切会话保留 lastUserText（重新生成要用），其余引用一律作废
    clearViewState({ keepLastUser: true });
    sessionID = ev.session_id || '';
    restoreWorkTimer();   // 会话 id 落定：把服务端记着的上一轮耗时显示出来
    // sessionID 换了才刷按钮：viewRunning()（当前视图是否在跑）刚变成真值，
    // 打断按钮的提示要据此标不标「（正在运行的会话）」。早先在 loadSession 里刷，
    // 那时 sessionID 还没换，提示恒为「不在当前视图」——切回正在跑的那个会话时
    // 仍然标着后台运行。
    syncSendBtn();

    (ev.messages || []).forEach(function (m, msgIdx) {
      if (m.role === 'assistant') currentStep++;
      const col = ensureCol();
      const prevCount = col.children.length;
      const blocks = m.content || [];
      blocks.forEach(function (b) {
        // ⚠️ 单块渲染失败**绝不能**让整次回放中断：本函数末尾还有 renderSessions
        // （重打侧栏高亮）、scrollBottom、syncComposerMode 等状态同步。
        // 一旦中途抛出，会话切了但侧栏高亮还停在上一个会话 —— 实测就是这么发生的
        // （一个 name 缺失的 tool_use 块把 65 条消息的回放整个打断）。
        // 这里吞掉异常并打日志：回放是「尽力重建视图」，坏一块不该毁掉整屏。
        try {
          if (b.type === 'text') {
            if (m.role === 'user') {
              closeText();
              // origin=steer 是「运行中转向」注入的插话：回放时仍按转向渲染。
              // 否则切会话/重启后它就成了一条普通提问 —— 用户分不清自己当时
              // 是在插话还是在提问，编辑/重发按钮的落点也跟着含糊。
              if (m.origin === 'steer') addSteer(b.text || '', true);
              else addUser(b.text || '');
              lastUserText = b.text || '';
            } else {
              appendText(b.text || ''); // 助手段落：markdown 渲染
            }
          } else if (b.type === 'tool_use') {
            closeText();
            addTool(toolLabel(b.name, b.input), {
              name: b.name,
              path: toolFilePath(b.name, b.input),
              id: b.id, input: b.input, historical: true
            });
          } else if (b.type === 'tool_result') {
            const result = CodeForgeWorkbench.jsonObject(b.content);
            settleToolResult(b.tool_use_id, {
              ...result, success: !b.is_error && result.success !== false,
              error: result.error || (b.is_error ? b.content : '')
            });
          }
        } catch (err) {
          console.warn('[replay] 跳过无法渲染的历史块', b && b.type, err);
        }
      });
      for (let k = prevCount; k < col.children.length; k++) {
        col.children[k].dataset.msgSeq = String(msgIdx);
      }
      if (col.children.length === prevCount && col.lastElementChild && !col.lastElementChild.dataset.msgSeq) {
        col.lastElementChild.dataset.msgSeq = String(msgIdx);
      }
    });
    closeText();
    // 切回「正在后台运行」的会话：补上已流出但尚未落盘的思考/正文片段。
    // 运行中不挂操作栏（与正常流式输出期间一致，idle 时再出现）。
    //
    // ⚠️ 读的是**该会话自己**的桶（streams），不是某个全局槽：并发时槽若被
    // 别的会话占了，把它的片段贴到这一屏就是串内容。
    const runningHere = viewRunning();
    if (!runningHere) finishToolRows();
    if (runningHere) {
      const st = streams.get(ev.session_id) || { reason: '', text: '' };
      if (st.reason) appendReason(st.reason);
      if (st.text) appendText(st.text, true);
    }
    if (lastReply && !runningHere) {
      addActions(lastReply, workElapsed != null ? workElapsed : Number(workLastBySession[sessionID]) || 0, true);
    }
    // 切会话/回放历史后一律回到「跟随最新」状态：用户对新会话的默认预期是看最新内容，
    // 而不是继承上一个会话「当时翻到了中间」的跟随状态。
    followTail = true;
    scrollBottom(true);
    syncComposerMode(); // 空会话回放 → 居中；有历史 → 下放底部
    // 切会话后旧白名单属于上一个会话：先清掉，等 checkpoints 事件到达再挂按钮。
    // 各条消息的 dataset.rawText 也一并作废（气泡已被重建）。
    editableBacks = new Set();
    syncUserEditButtons();
    renderSessions(sessionsCache); // 高亮切换后的 active
    if (workbench) workbench.approvalsFor(sessionID).forEach(addApproval);
    loadSessionList2();
    if (pendingSearchJump && pendingSearchJump.sessionID === sessionID) {
      const jump = pendingSearchJump;
      pendingSearchJump = null;
      scrollToSearchHit(jump.seq, jump.query);
    }
  }

  // ---------- 设置 → MCP 服务：列表管理 + 新增表单 ----------
  function togglePlugin(name, enabled) {
    fetch('/api/plugins', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, enabled: enabled })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.warning) addInfo(d.warning);
      renderMcpSettings();
    });
  }
  function deletePlugin(name) {
    return fetch('/api/plugins?name=' + encodeURIComponent(name), { method: 'DELETE' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        // 查 d.ok：删除失败时静默重绘会让界面显示「已删」而条目其实还在，
        // 用户无从察觉，只能反复点。
        if (d && d.ok === false) { addError('删除失败：' + (d.error || '未知错误')); return; }
        renderMcpSettings();
      }).catch(function (e) { addError('删除失败：' + e); });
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
  // 新增表单
  // 类型切换：stdio 要「启动命令 + 参数 + 环境变量」，远程只要「端点 URL」。
  // 用 .hidden 类而非 hidden 属性——.f-field 是 display:flex，属性会被样式覆盖。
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
  document.getElementById('mcp-f-add').addEventListener('click', function () {
    const result = document.getElementById('mcp-f-result');
    function fail(msg) { result.className = 'mf-test-result fail'; result.textContent = msg; }
    const name = document.getElementById('mcp-f-name').value.trim();
    // 显示名（别名）可留空：留空时服务端 Label() 回退到 name，界面就显示英文标识。
    const displayName = document.getElementById('mcp-f-display').value.trim();
    const type = mcpTypeSel ? mcpTypeSel.value : 'mcp';
    const remote = type === 'mcp-http';
    const cmd = document.getElementById('mcp-f-cmd').value.trim();
    const endpoint = document.getElementById('mcp-f-endpoint').value.trim();
    const args = document.getElementById('mcp-f-args').value.trim();
    const envRaw = document.getElementById('mcp-f-env').value.trim();
    const desc = document.getElementById('mcp-f-desc').value.trim();
    if (!name) { fail('名称不能为空'); return; }
    // 校验与服务端同源（handlePlugins POST），前端先拦一遍给出即时反馈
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
    fetch('/api/plugins', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name, display_name: displayName, type: type,
        command: cmd, endpoint: endpoint,
        args: args ? args.split(/\s+/) : [],
        description: desc || (remote ? '远程 MCP 服务' : 'MCP 服务'),
        env: env
      })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok) {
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
        // 添加成功后跳回「已注册服务」，新条目就在列表顶部
        setMcpPane('mcp-pane-list');
      } else {
        fail(d.error || '添加失败');
      }
    });
  });
  // 分栏切换：已注册服务 / 添加服务。切到列表时刷新一次（停用/删除后状态可能已过期）。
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

  // 进入设置 MCP 页时刷新（绑定放在 settingsOverlay 声明之后，见下方设置区）

  // ---------- 左侧对话导航条（贴分栏拖动条，以它为中心竖向扩展） ----------
  // 每轮对话一条：悬停（桌面）/按住（触屏）拉长 + 右侧浮出预览卡
  // （用户问题加粗 + AI 回复前 3 行 + …）；整体在主对话框上下居中。
  const mmRail = document.createElement('div');
  mmRail.id = 'mm-rail';
  messagesEl.parentElement.appendChild(mmRail); // 挂 #main（position:relative）
  let mmRounds = [];        // [{el(条), userEl, replyText}]
  let mmRebuildTimer = null;
  let mmAnim = null;

  // 从消息列收集「一轮对话」：一条用户消息 + 其后所有助手文本（拼接）
  function mmCollectRounds() {
    const rounds = [];
    let cur = null;
    messagesEl.querySelectorAll('.msg-col > *').forEach(function (el) {
      if (el.classList.contains('msg-user')) {
        cur = { userEl: el, replyText: '' };
        rounds.push(cur);
      } else if (cur && (el.classList.contains('msg-assistant') || el.classList.contains('md'))) {
        cur.replyText += (cur.replyText ? '\n' : '') + (el.textContent || '').trim();
      }
    });
    return rounds;
  }

  // 重建导航条（内容变化后防抖调用）
  function mmRebuild() {
    const rounds = mmCollectRounds();
    mmRounds = [];
    mmRail.style.display = rounds.length ? '' : 'none';
    const top = Math.max(0, (mmRail.clientHeight - rounds.length * 10) / 2);
    const open = e => e.currentTarget.classList.add('open');
    const close = e => e.currentTarget.classList.remove('open');
    render(rounds.map(({ userEl, replyText }, i) => {
      const lines = replyText.split('\n').filter(Boolean).slice(0, 3);
      return h('div', { class: 'mm-bar', style: { top: top + i * 10 },
        ref: el => { if (el) mmRounds[i] = { el, userEl }; },
        onPointerEnter: open, onPointerLeave: close, onPointerUp: close, onPointerCancel: close,
        onPointerDown: e => { open(e); e.currentTarget.setPointerCapture(e.pointerId); },
        onClick: e => { e.stopPropagation(); mmScrollTo(userEl); } },
        h('div', { class: 'mm-card' },
          h('div', { class: 'mm-q' }, (userEl.textContent || '（无文字）').slice(0, 120)),
          h('div', { class: 'mm-a' }, lines.length ? lines.join('\n') + '\n…' : '（AI 暂未回复）')));
    }), mmRail);
  }

  // 轨道定位：贴分栏拖动条，整体垂直居中于对话面板
  function mmSyncSize() {
    const mRect = messagesEl.getBoundingClientRect();
    const mainRect = messagesEl.parentElement.getBoundingClientRect();
    // 以分栏拖动条为中心：轨道高度取消息区 60%（上下居中），定位在其右 8px
    mmRail.style.left = '2px';
    mmRail.style.top = (mRect.top - mainRect.top + mRect.height * 0.2) + 'px';
    mmRail.style.height = Math.max(120, mRect.height * 0.6) + 'px';
  }

  // 平滑滚动到目标（easeInOutCubic，时长随距离自适应）
  function mmScrollTo(el) {
    const mTop = messagesEl.getBoundingClientRect().top;
    const target = el.getBoundingClientRect().top - mTop + messagesEl.scrollTop - 14;
    mmAnimateScroll(Math.max(0, Math.min(target, messagesEl.scrollHeight - messagesEl.clientHeight)));
  }
  function mmAnimateScroll(to) {
    if (mmAnim) cancelAnimationFrame(mmAnim);
    const from = messagesEl.scrollTop;
    const delta = to - from;
    if (Math.abs(delta) < 2) return;
    const dur = Math.min(650, 260 + Math.abs(delta) / 5);
    const t0 = performance.now();
    function ease(t) { return t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
    function step(now) {
      const p = Math.min(1, (now - t0) / dur);
      messagesEl.scrollTop = from + delta * ease(p);
      if (p < 1) mmAnim = requestAnimationFrame(step); else mmAnim = null;
    }
    mmAnim = requestAnimationFrame(step);
  }

  // 滚动高亮当前视口内的条
  function mmUpdateView() {
    if (!mmRounds.length) return;
    const mTop = messagesEl.getBoundingClientRect().top;
    const ch = messagesEl.clientHeight;
    let activeSet = false;
    mmRounds.forEach(function (r) {
      const top = r.userEl.getBoundingClientRect().top;
      const vis = !activeSet && top >= mTop - 4 && top < mTop + ch * 0.5;
      r.el.classList.toggle('active', vis);
      if (vis) activeSet = true;
    });
  }

  messagesEl.addEventListener('scroll', mmUpdateView, { passive: true });
  const mmScheduleRebuild = function () {
    if (mmRebuildTimer) return;
    mmRebuildTimer = setTimeout(function () {
      mmRebuildTimer = null;
      mmSyncSize();
      mmRebuild();
      mmUpdateView();
    }, 250);
  };
  new MutationObserver(mmScheduleRebuild).observe(messagesEl, {
    childList: true, subtree: true, characterData: true
  });
  new ResizeObserver(mmScheduleRebuild).observe(messagesEl);
  mmSyncSize();
  mmRebuild();
  mmUpdateView();

  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/ws');
    ws.addEventListener('open', function () {
      wsReady = true;
      sendVisibility(); // 告知服务端当前页面是否可见（决定任务完成是否弹系统通知）
      loadModels(); // 连接后预取模型名与思考分级（供操作栏显示模型名称）
      queueWorkbenchView();
    });
    ws.addEventListener('close', function () {
      wsReady = false;
      sending = false;
      sessionChanging = false;
      // 切换到一半连接断了：待认领的 id 再也等不到回包，留着会让将来某一帧
      // **非请求**的同会话 history 被误当成回包放行，把整屏拽走。必须清。
      awaitingHistoryFor = null;
      composerEpoch++;
      queueWorkbenchView();
      setTimeout(connectWS, 2000); // 断线重连
    });
    ws.addEventListener('message', function (e) {
      let ev;
      try { ev = JSON.parse(e.data); } catch (_) { return; }
      if (ev.session_id && typeof ev.event_seq === 'number' && ev.event_seq > 0) {
        sessionState.observe(ev.session_id, ev.event_seq);
      }
      switch (ev.type) {
        case 'ready':
          sessionState.ready(ev.running_sessions);
          if (ev.config) {
            applyConfigModel(ev.config);
            refreshThinkingSpec();
            renderModelBtn();
          }
          syncSendBtn();
          renderSessions(ev.sessions || []);
          // ready 帧带着各会话最近一轮的耗时：刷新页面后前端是空的，
          // 没有它就显示不出「工作了 X 时间」。
          if (ev.worked) workLastBySession = ev.worked;
          expireApprovals(new Set(ev.pending_approval_ids || []));
          workbench?.resetApprovals();
          if (!viewRunning()) clearRunVisuals();
          if (!sessionID) {
            restoreStartSession();
          } else if (runningSessions.has(sessionID) && lastSeqBySession.has(sessionID)) {
            wsSend({ type: 'replay', session_id: sessionID, last_seq: lastSeqBySession.get(sessionID) || 0 });
          } else {
            loadSession(sessionID, true);
          }
          break;
        case 'replay_gap':
          if (ev.session_id && ev.session_id === sessionID) loadSession(sessionID, true);
          break;
        case 'replay_done':
          break;
        case 'hitl_resolved':
          resolveApprovalCard(ev);
          break;
        case 'sessions':
          renderSessions(ev.items || []);
          // 会话列表帧带着「最近一轮耗时」：刷新页面后前端是空的，
          // 没有这批数据就显示不出「工作了 X 时间」（计时本来就是内核算的）。
          if (ev.worked) {
            workLastBySession = ev.worked;
            if (!workStartedAt) {
              const last = workLastBySession[sessionID];
              if (last) {
                workElapsed = Number(last);
                renderWorkTimer();
                syncActionWorkTime(workElapsed);
              }
            }
          }
          break;
        case 'history':
          // 权威快照到达：编辑重发的乐观改动已被库里的样子取代，pendingEdit 落地。
          //
          // ⚠️ 会话守卫（2026-09-27）：history 有两类来源 ——
          //   ① 我请求的（load_session 回包）：必须放行，哪怕它的 session_id 与当前
          //      视图不同 —— 那正是「正在切过去」；
          //   ② 服务端主动推的（编辑重发 EventEdit 之后补的那一帧）：若当前视图
          //      已经换成别的会话，无条件 replayHistory 会把整屏拽回去
          //      （loadSession 允许运行中调用，窗口真实存在）。
          //
          // ⚠️⚠️ 只有**确实认领**的那一帧才能清 awaitingHistoryFor（2026-09 修复）。
          // 原来是无条件清，于是这条链成立：视图停在 A、A 正在编辑重发或断点重试
          //（服务端在 EventEdit 后补一帧 history(A)，ws_handler.go 里那个分支）→
          // 用户点 B（awaitingHistoryFor=B）→ history(A) 到达，它因
          // 「session_id === 当前视图」被放行，顺手把 awaitingHistoryFor 清空 →
          // 随后真正的 history(B) 因「已无待认领」而被当成别的会话的推送丢弃 →
          // sessionID 停在 A、侧栏高亮也停在 A → 用户以为在 B 里发的消息，被
          // submitMessage 的 `viewRunning()` 判成「当前会话在跑」→
          // steerNow 灌进 A，界面上还标着「转向」。
          // 症状就是「同项目两个会话没法并发，后台那个凭空多一条转向」。
          //
          // 同理，被拒绝的帧也**不能**清：它不是回包，清掉等于凭空取消用户的切换。
          const mine = !!ev.session_id && awaitingHistoryFor === ev.session_id;
          if (ev.session_id && !mine && ev.session_id !== sessionID) {
            addInfo('另一个会话的历史更新已忽略（当前视图未切换）');
            break;
          }
          if (mine) awaitingHistoryFor = null;
          pendingEdit = false;
          replayHistory(ev);
          break;
        case 'session':
          // 只认两种情况：① 本会话自己的启动回报；② 还没有会话时的新建回报
          // （doNewSession 把 sessionID 清空等这帧回填）。
          //
          // ⚠️ 原来判据是「没在跑就照单全收」：视图停在 A、B 起跑发来 session(B)，
          // 视图就被拽到 B —— 于是用户以为自己在 A 里操作，实际发消息落到 B。
          if (ev.session_id && (ev.session_id === sessionID || sessionID === '')) {
            if (sessionID !== ev.session_id) composerEpoch++;
            sessionID = ev.session_id;
            sessionChanging = false;
            restoreWorkTimer();
            queueWorkbenchView();
          }
          break;
        case 'todo':
          // 任务清单只画当前视图会话的（load_session/new_session/工具写入都会带 session_id）
          // 兼容 sessionID 尚未就绪（新建会话时）：允许空 sessionID 直接渲染
          if (ev.session_id && (sessionID === '' || ev.session_id === sessionID)) renderTodoBar(ev.todos || []);
          break;
        case 'checkpoints':
          // 服务端下发的可编辑白名单 + 回滚点（切会话、每轮结束、编辑后都会来）。
          // 只认当前视图会话的：后台会话的白名单不该影响这一屏的按钮。
          if (!ev.session_id || ev.session_id === sessionID) {
            setEditables(ev.editables || []);
            checkpointSteps = ev.steps || [];
            workbench?.setCheckpoints(checkpointSteps);
            // 最后一轮没跑完（打断 / 报错 / 刷新后重新连上）时，服务端给出可重试锚点。
            // 页面刷新后视图是无状态的，只能靠服务端判；run 结束后的 checkpoints
            // 一定在 idle 之后到达，所以这里直接按结果挂/摘圆环即可。
            resumeBack = Math.max(-1, Number(ev.resume_back));
            if (resumeBack >= 0 && !viewRunning()) showResumeRing();
            else removeResumeRing();
          }
          break;
        case 'edit':
          // 历史已被截断到这条用户消息。这里**只重置流式状态**，不碰已有节点：
          // 紧接着服务端会补发一帧 history 权威快照，由 replayHistory 按库里的样子
          // 重建视图（编辑点之前的历史、各条工具卡片都会保留）。
          //
          // ⚠️ 旧实现在这里 messagesEl.innerHTML = '' 清空整列、只留这一条提问 ——
          // 那会把编辑点之前的历史一并抹掉，用户看到的就是「操作记录全没了」
          //（2026-09-22 反馈）。
          if (!ev.session_id || ev.session_id === sessionID) {
            resetStreamRefs();
          }
          break;
        case 'rewind':
          // 文件已按检查点回滚：给一条可见反馈（含还原/删除/失败计数）。
          if (ev.result && frameIsMine(ev)) addInfo(describeRewind(ev.result));
          break;
        case 'info':
          // 服务端的一般性提示（纯告知，不改状态）：如「已补上 N 条被打断的工具调用记录」。
          // 只画当前视图会话的，后台会话的提示不该插进这一屏。
          if (ev.text && (!ev.session_id || ev.session_id === sessionID)) addInfo(ev.text);
          break;
        case 'context':
          // 上下文占用只画当前视图会话的（后台会话结束也会下发它自己的 context）
          if (!ev.session_id || ev.session_id === sessionID) renderCtxUsage(ev);
          break;
        case 'busy':
          // 运行态先无条件登记：这是「有会话在跑」的权威来源，侧栏转圈与
          // 发送键形态都读它，**与当前视图是哪一屏无关**。
          sessionState.begin(ev.session_id || sessionID);
          taskStatuses.delete(ev.session_id || sessionID);
          syncRunBadges();
          // ⚠️ 下面开始的一切都只属于**当前视图**，别的会话的 busy 一行都不许碰。
          //
          // 原来这里没有任何归属判定，一次做 15 件事（清流式片段 / lastReply /
          // optimisticBubble、resetSubagentCards、expireApprovals、finishToolRows、
          // showThinking…）。同项目两个会话并发时，B 的 busy 到达会把 A 正在流的
          // 内容清掉并盖上「正在思考」—— 两屏内容互相覆盖（2026-09 反馈）。
          if (!frameIsMine(ev)) break;
          // 新的一轮：上一轮的「执行过程」折叠块另起一块。
          execFold = null;
          // 工作计时开始：起点由服务端给（内核计时），前端只负责显示。
          startWorkTimer(ev.started_at);
          sending = false;
          lastReply = '';
          hasModelReplied = false; // 新一轮开始：重置回复标记
          // busy 到达 = 服务端已把用户消息追加进历史 → 乐观气泡不再是幻影，清掉引用
          // （节点本身留着，那是真实消息）。
          optimisticBubble = null;
          removeRetry();
          removeResumeRing();
          resetSubagentCards();
          // 上一轮的待决审批必然已失效（服务端 stopSession 先执行才起新一轮）。
          expireApprovals();
          // ⚠️ 这里**不能**用 clearRunVisuals 全量：busy 紧接着要 showThinking()，
          // 全量里的 removeThinking() 会把刚要建的提示拆掉。
          // 只收尾「被取代的那一轮不会再来事件」的部分：工具卡与参数生成占位。
          finishToolRows();
          if (pendingToolEl) { pendingToolEl.remove(); pendingToolEl = null; }
          syncSendBtn();
          showThinking();
          syncRunBadges();
          // 运行中不给编辑入口（上下文正在被消费）：按钮在 syncUserEditButtons 里统一摘掉。
          syncUserEditButtons();
          break;
        case 'step':
          if (frameIsMine(ev)) currentStep = Number(ev.step) || 0;
          break;
        case 'done':
          if (ev.session_id || sessionID) taskStatuses.set(ev.session_id || sessionID, 'done');
          break;
        case 'retry':
          if (!frameIsMine(ev)) break; // 后台会话的重试提示不画进当前视图
          removeThinking();
          addRetry(ev.error || '', Number(ev.attempt) || 0, Number(ev.max_attempts) || 0);
          break;
        case 'steer_queued':
          // 服务端确认转向指令已入队，等待下一个步骤边界并入（气泡已乐观显示「等待并入」）。
          break;
        case 'steer':
          // 服务端已把转向指令并入上下文：气泡标注从「等待并入」变成「已并入」，
          // 让用户看见话确实被接住了，而不是石沉大海。
          if (!frameIsMine(ev)) break;
          markSteerMerged();
          break;
        case 'compress':
          // 上下文越过压缩线，服务端已自动压缩。这一段是「无声发生」的关键动作，
          // 必须告诉用户：否则他会以为历史丢了（实际完整保留，只是送模内容变了）。
          if (!frameIsMine(ev)) break;
          (function () {
            const ci = ev.compress || {};
            if (ci.degraded) {
              addInfo('上下文超出阈值，已临时压缩历史（' + fmtTokens(ci.before) + ' → ' +
                fmtTokens(ci.after) + ' tokens）。' + (ci.reason || ''));
              return;
            }
            const added = Number(ci.added) || 0;
            const total = Number(ci.summarized) || 0;
            addInfo('上下文已自动摘要压缩：' + added + ' 条历史并入摘要' +
              (total ? '（累计 ' + total + ' 条）' : '') + '，' +
              fmtTokens(ci.before) + ' → ' + fmtTokens(ci.after) + ' tokens。完整历史仍保留在会话中。');
          })();
          break;
        case 'reasoning':
          // 累加**在守卫之前**、但写进**该帧自己会话的桶**：切到别的会话时
          // 这一会话仍在流式输出，片段要留着，切回来才补得上（见 replayHistory）。
          streamOf(ev.session_id).reason += ev.text || '';
          if (!frameIsMine(ev)) break;
          hasModelReplied = true;
          removeResumeRing();
          removeThinking();
          removeRetry();
          appendReason(ev.text || '');
          break;
        case 'text':
          streamOf(ev.session_id).reason = '';
          streamOf(ev.session_id).text += ev.text || '';
          if (!frameIsMine(ev)) break;
          hasModelReplied = true;
          removeResumeRing();
          removeThinking();
          removeRetry();
          foldReason();
          appendText(ev.text || '', true);
          break;
        case 'tool_pending': {
          // 工具调用参数正在流式生成（大参数要生成几十 KB）：立即给出反馈，
          // 不然这几分钟界面看起来像卡死。真正的 tool_call 卡片到达后替换。
          const st = streamOf(ev.session_id); st.reason = ''; st.text = '';
          if (!frameIsMine(ev)) break;
          removeThinking();
          removeRetry();
          foldReason();
          closeText();
          if (pendingToolEl) pendingToolEl.remove();
          pendingToolEl = addInfo('正在生成工具调用参数…');
          break;
        }
        case 'tool_call': {
          const stc = streamOf(ev.session_id); stc.reason = ''; stc.text = '';
          if (!frameIsMine(ev)) break;
          hasModelReplied = true;
          if (pendingToolEl) { pendingToolEl.remove(); pendingToolEl = null; }
          // 该段内容此刻已写入会话消息：思考丢弃、正文交给历史回放，不再算未落盘
          removeThinking();
          removeRetry();
          foldReason();
          closeText();
          const name = ev.tool_name || '工具';
          // stats 与 diff 同源（服务端 previewFor 一次算出）：徽标 +N/-M 与点开的
          // diff 面板不会互相矛盾。改过文件的卡片可点开看改动位置。
          addTool(toolLabel(name, ev.tool_input), {
            name: name,
            stats: ev.diff_stats,
            diff: ev.diff,
            path: toolFilePath(name, ev.tool_input),
            id: ev.tool_call_id, input: ev.tool_input, step: ev.step
          });
          break;
        }
        case 'subagent': {
          // 子智能体实时进度：每个子任务一张卡片，status 驱动样式
          const ss = streamOf(ev.session_id); ss.reason = ''; ss.text = '';
          if (!frameIsMine(ev)) break;
          removeThinking();
          foldReason();
          closeText();
          addSubagentCard(ev.subagent || {});
          break;
        }
        case 'tool_result':
          if (!frameIsMine(ev)) break;
          if (pendingToolEl) { pendingToolEl.remove(); pendingToolEl = null; }
          removeThinking();
          settleToolResult(ev.tool_call_id, ev.result || { success: false });
          closeText();
          // 工具执行结束后，模型通常会再次被调用；在下一段 reasoning/text 到来前明确提示等待。
          if (viewRunning() && !activeTools.size) showThinking();
          break;
        case 'hitl_request':
          workbench?.addApproval(ev);
          if (frameIsMine(ev)) {
            removeThinking();
            removeRetry();
            foldReason();
            closeText();
          }
          addApproval(ev);
          break;
        case 'warn': {
          // 警告帧（目前只有限流）。**刻意不走 error 分支的任何收尾动作**：
          // clearRunVisuals / foldReason / closeText / dropOptimisticBubble
          // 全是「这轮彻底作废」用的，而限流时这轮只是没跑完 —— 用户的提问
          // 还挂在界面上等着回答，把它抹掉比标红更糟。
          // 只做两件收尾：解锁发送态 + 折叠思考区（否则「正在思考」一直转）。
          if (!frameIsMine(ev)) break;
          if (ev.session_id || sessionID) taskStatuses.set(ev.session_id || sessionID, 'error');
          sending = false;
          sessionChanging = false;
          expireApprovals();
          removeThinking();
          foldReason();
          addWarn(describeLLMError(ev.error || '请求被限流，请稍后重试'));
          break;
        }
        case 'error': {
          if (ev.session_id && !frameIsMine(ev)) {
            taskStatuses.set(ev.session_id, 'error');
            break;
          }
          sending = false;
          sessionChanging = false;
          // ⚠️ 这里**刻意不清** awaitingHistoryFor。
          //
          // error 帧不只来自切换失败 —— 后台会话的报错也走这一支。若无条件清，
          // 用户点着 B、A 的任务恰好报错，就会把待认领的 id 清掉，随后 history(B)
          // 被判成「别的会话的推送」丢弃，sessionID 留在 A —— 正是 2026-09 修过
          // 的那个 bug，换条路径复发。残留一个等不到回包的 id 最多让某个**别的**
          // 会话的历史帧被误放行（需要那个会话在另一处跑编辑重发），比上面罕见得多。
          //
          // ⚠️ error 帧**不带** session_id（服务端 sendErr 只发 type+error），
          // 所以只能靠「当前视图没在跑、却有别的在跑」来判定它来自后台。
          // 拿不到具体是哪个会话时就不猜标题，只如实说「后台任务出错」。
          if (anyRunning() && !viewRunning()) {
            let bgId = '';
            runningSessions.forEach(function (id) { if (!bgId) bgId = id; });
            const emeta = sessionsCache.find(function (s) { return s.id === bgId; });
            addError('后台会话「' + ((emeta && emeta.title) || bgId || '未命名') + '」出错：' + describeLLMError(ev.error));
            break;
          }
          expireApprovals();
          if (sessionID) taskStatuses.set(sessionID, 'error');
          clearRunVisuals();
          foldReason();
          closeText();
          addError(describeLLMError(ev.error || '未知错误'));
          // 幻影气泡回滚：只在**没等到 busy** 时做 —— 收到 busy 就说明用户消息已经
          // 落进历史，此刻的 error 是上游/工具层的问题，动它就是删掉用户真说过的话。
          dropOptimisticBubble();
          // 编辑重发在「服务端截断之前」就失败（例如 back 定位不到那条消息）时，
          // 既不会有 edit 帧也不会有 history 帧 —— 界面停在乐观改动后的状态，
          // 与库里的实际历史对不上。主动拉一次会话，把视图拉回真相。
          if (pendingEdit) {
            pendingEdit = false;
            restoreAfterFailedEdit();
          }
          break;
        }
        // workspace_blocked：会话切换被拒（工作区被另一个正在跑的任务占着）。
        //
        // ⚠️ 它**只是提示**，绝不能碰 sessionChanging / sessionID / 乐观气泡。
        // 之前这里用的是 error 帧，而 case 'error' 会无条件执行
        // `sessionChanging = false` 与 `dropOptimisticBubble()`；
        // 这一帧抢在随后的 history 帧之前到达，切换状态机被打断，
        // sessionID 永远不更新 —— 用户以为在会话 B、实际视图停在 A，
        // 于是他发的消息被 steerNow 判成「转向后台任务」落进 A。
        // 那条「已把这条指令转向到后台正在运行的任务」就是这么来的。
        case 'workspace_blocked': {
          // ⚠️ 这一帧**不带** session_id（服务端在 load_session 分支直接发的，
          // 见 ws_handler.go），所以无法也不需要按会话过滤：它本来就是
          // 「你刚点的那个会话切不过去」这一次的提示。
          addInfo(ev.text || '当前工作区与该会话不一致，请重新打开该项目后再执行');
          break;
        }
        case 'work_done':
          // 被打断 / 被新任务取代的那一轮：服务端把这一轮的耗时算好发过来。
          // 只认**当前这一轮**的计时起点，否则旧任务的结果会盖掉新任务的计时。
          if (frameIsMine(ev) && ev.started_at && ev.started_at === workStartedAt) {
            stopWorkTimer(ev.worked_ms);
          }
          break;
        case 'idle': {
          // ⚠️ 顺序要紧：运行态**无条件**摘除，DOM 收尾才受归属判定管。
          //
          // 原来是一句 `if (ev.session_id !== sessionID) break;` 把两者一起挡掉，
          // 于是别的会话跑完后 running 永远清不掉 —— 单槽被一个已结束的会话占住，
          // 侧栏转圈与发送键形态从此失真。
          sessionState.finish(ev.session_id);
          if (ev.reason === 'cancelled' && (ev.session_id || sessionID)) taskStatuses.set(ev.session_id || sessionID, 'cancelled');
          if (!frameIsMine(ev)) {
            // 后台会话跑完：只刷侧栏与按钮，不碰当前这一屏的任何节点。
            syncRunBadges();
            syncSendBtn();
            break;
          }
          sending = false;
          expireApprovals();
          clearRunVisuals();
          foldReason();
          closeText();
          // 本轮结束：耗时用服务端算好的 worked_ms（前端不自己计时）。
          stopWorkTimer(ev.worked_ms);
          if (lastReply) addActions(lastReply);
          hasModelReplied = false;
          syncSendBtn();
          syncRunBadges();
          // 一轮结束：重新按白名单挂上编辑按钮（最近 N 条用户消息）。
          syncUserEditButtons();
          maybeShowPlanActions();
          // 一轮结束仍未收到权威快照 = 编辑重发在中途失败了（异常路径）：
          // 同样把视图拉回库里的样子，别让乐观改动留在屏幕上。
          if (pendingEdit) {
            pendingEdit = false;
            restoreAfterFailedEdit();
          }
          // 兜底：正常路径下 busy 已把 optimisticBubble 清成 null，这里是 no-op；
          // 若这一轮压根没起步（没收到 busy），它就是条没落库的幻影 —— 移除，
          // 否则多出来的 .msg-user 会让 ✎ 的 back 序号全体错位。
          dropOptimisticBubble();
          syncComposerMode();
          break;
        }
      }
      queueWorkbenchView();
    });
  }
  connectWS();

  // ---------- 工作区状态 ----------
  // 初始化：回读后端当前工作区（发消息、侧栏归属都以它为准）
  loadSessionList2();

  function setWorkspace(path, projectName, attachCurrent = true) {
    if (pendingUploads || sending || workspaceChanging || sessionChanging) {
      return Promise.resolve({ ok: false, error: '文件上传、发送或切换尚未完成，请稍候再切换工作区' });
    }
    const previous = workspaceRoot;
    workspaceChanging = true;
    composerEpoch++;
    workspaceRoot = path || '';
    // 返回 Promise：需要「先切工作区、再新建会话」的调用方必须等它，否则 new_session 会
    // 抢在清空请求前面到达服务端，新会话被挂到上一个项目下（见「新建项目」按钮）。
    // ⚠️ resolve 成 {ok, error}：fetch 对 400 也是 resolve，**调用方必须看 ok** ——
    // 服务端会拒绝不存在的目录，忽略状态码会把「切换失败」当成成功。
    const done = fetch('/api/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, project_name: projectName })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        return { ok: r.ok, sessionID: d?.session_id, error: (d && d.error) || '' };
      });
    }).then(function (res) {
      // 新建的空工作区会话选中工作区后，把该会话归属到新工作区
      // （否则它会一直留在「未选择工作区」分组，名字不更新）。
      // ⚠️ 只在**切换成功**时做：失败时这个路径是坏的，写进会话键又是一次损坏。
      if (attachCurrent && projectName === undefined && res.ok && path && sessionID) {
        const cur = sessionsCache.find(function (s) { return s.id === sessionID; });
        if (cur && !cur.workspace) {
          fetch('/api/sessions', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: sessionID, workspace: path })
          }).then(function () { loadSessionList(); });
        }
      }
      if (!res.ok) workspaceRoot = previous;
      return res;
    }).catch(function (err) {
      workspaceRoot = previous;
      return { ok: false, error: err.message || '无法切换工作区' };
    }).finally(function () {
      workspaceChanging = false;
      loadSessionList2();
      queueWorkbenchView();
    });
    return done;
  }
  // 内置目录浏览选择器（Linux/macOS/Termux 等没有原生对话框的平台）。
  //   mode='dir'（默认）：只列子目录，确认键「选择当前目录」→ onPick(当前路径)；
  //   mode='file'：目录可进入、文件可点选（高亮），确认键「选择此文件」→ onPick(绝对路径)。
  // 面板 DOM 只建一次并复用，所以 mode / 回调 / 当前选中项放在外层变量里。
  //
  // 重复点击**不需要**额外守卫：面板复用同一个 DOM 节点（getElementById），
  // 每次点击只是重置到起始目录并再发一次列举；并发的旧响应由 fetchTreeInto
  // 里的序号丢弃，最后一次点击的意图必然胜出。
  // 真正让用户「点好几次」的是**反馈缺失** —— 列举期间界面是一片空白，
  // 看起来像没弹出。现在那段时间显示「读取中…」（安卓 2026-10 反馈）。
  let pickerMode = 'dir', pickerOnPick = null, pickerSel = '', pickerFileFilter = '';
  function openBuiltinPicker(startPath, mode, onPick, fileFilter) {
    pickerMode = mode === 'file' ? 'file' : 'dir';
    pickerOnPick = onPick || null;
    pickerFileFilter = pickerMode === 'file' && fileFilter === 'image' ? 'image' : '';
    pickerSel = '';
    let picker = document.getElementById('picker-overlay');
    if (!picker) {
      picker = document.createElement('div');
      picker.id = 'picker-overlay';
      CFGApp.mountDialog(picker, 'picker');
      document.body.appendChild(picker);
      picker.querySelector('#picker-cancel').addEventListener('click', function () {
        pickerSel = '';
        hideWithAnim(picker);
      });
      picker.querySelector('#picker-ok').addEventListener('click', function () {
        if (pickerMode === 'file') {
          if (!pickerSel) return;           // 没选文件时按钮是禁用的，这里兜底
          const picked = pickerSel;
          pickerSel = '';
          hideWithAnim(picker);
          if (pickerOnPick) pickerOnPick(picked);
          return;
        }
        const cur = picker.dataset.current || '';
        hideWithAnim(picker);
        // 目录模式同样走 onPick：把选中路径交回调用方（「新建项目」弹窗），
        // 切不切、什么时候切由调用方决定。
        if (pickerOnPick) pickerOnPick(cur);
      });
    }
    const okBtn = picker.querySelector('#picker-ok');
    okBtn.textContent = pickerMode === 'file' ? '选择此文件' : '选择当前目录';
    okBtn.disabled = pickerMode === 'file'; // 文件模式：选中文件后才可确认
    picker.classList.remove('leaving', 'hidden');
    fetchTreeInto(picker, startPath || '');
  }

  // fetchTreeInto 列举一个目录并渲染到选择器面板。
  //
  // 提到 openBuiltinPicker 之外是为了可测（整段跑起来测行为，而不是正则断言源码），
  // 同时避免 openBuiltinPicker 变成一个既建 DOM 又发请求的巨型函数。
  function fetchTreeInto(picker, rel) {
    const okBtn = picker.querySelector('#picker-ok');
    // 换目录 = 之前选中的东西作废。pickerSel 里存的是**上一层的绝对路径**，
    // 不清的话：选中文件 → 点「.. 返回上一级」→ 列表已重绘、高亮消失，
    // 但「选择此文件」仍可点，点下去拿到的是子目录里的旧路径 ——
    // 界面上看像在选当前目录的文件，实际是别的层级的东西。
    pickerSel = '';
    // ⚠️ 只能是 `=== 'file'`：换目录作废的是**文件模式下已选中的那个文件**，
    // 所以要重新置灰的也只有文件模式。dir 模式的「选择当前目录」无论当前停在哪
    // 一层都该可点 —— 写成 `!== 'file'` 会让 dir 模式恒为 true，选择器弹出的
    // 第一帧按钮就被置灰，非 Windows 平台（Linux/macOS/Termux）因此完全选不了
    // 工作区目录，Windows 走系统对话框不受影响（2026-09 反馈）。
    if (okBtn) okBtn.disabled = pickerMode === 'file';
    const list = picker.querySelector('#picker-list');
    // 列举期间先给一条「读取中」。安卓上列目录经常要几百毫秒到几秒
    // （FUSE 层 + 存储分区），一片空白的列表会被当成「没弹出 / 弹了个空的」，
    // 用户于是连点几下 —— 每次点击又发一次请求，正好是「点好几次」的成因。
    const message = (text, warn = false) => h('div', { class: warn ? 'picker-empty picker-warn' : 'picker-empty' }, text);
    render(message('读取中…'), list);
    // 每次列举领一个序号：响应回来时若序号已不是最新的，说明用户又点了别处，
    // 这次结果作废。没有它，慢响应会把列表拉回用户早已离开的目录。
    const seq = (Number(picker.dataset.seq) || 0) + 1;
    picker.dataset.seq = String(seq);
    // picker=1：内置选择器要浏览工作区外的目录（如 Termux 的 ~/storage/shared），
    // 服务端只在这个模式下放行绝对路径 —— 不带它会被「路径越出工作区范围」403，
    // 表现正是「选择目录时列表永远为空」。
    fetch('/api/tree?depth=1&picker=1' + (rel ? '&path=' + encodeURIComponent(rel) : ''))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        // 迟到的响应不能覆盖已经切走的目录：用户在慢响应回来之前又点了别的目录，
        // 先发的请求后到 → 列表被拉回上一层，看起来就是「点了没反应」。
        // 只认最后一次请求的序号，早到的旧响应直接丢弃。
        if (picker.dataset.seq !== String(seq)) return;
        if (data.error) { // 出错明确显示，不再静默渲染成「无子目录」
          render(message(data.error || '浏览失败'), list);
          return;
        }
        // read_error：目录存在但读不出内容（安卓未授权时的 /storage/emulated/0、
        // Linux 上无权限的目录）。**不能**渲染成「无子目录」—— 两者在界面上
        // 一模一样，用户会以为目录本来就是空的，于是反复点、反复看到空列表，
        // 完全不知道缺的是 termux-setup-storage（安卓 2026-10 反馈：弹出来一个空挂载）。
        if (data.read_error) {
          render(message(data.read_error, true), list);
          picker.dataset.current = data.path || '';
          picker.querySelector('#picker-path').textContent = data.path || '';
          // 读不出内容时「选择当前目录」在 dir 模式下仍有意义（用户要的往往正是
          // 这个目录本身）；file 模式选不了任何东西，按钮保持置灰。
          okBtn.disabled = pickerMode === 'file';
          return;
        }
        picker.dataset.current = data.path || '';
        picker.querySelector('#picker-path').textContent = data.path || '';
        const items = data.items || [];
        const dirs = items.filter(it => it.is_dir);
        const files = pickerMode === 'file' ? items.filter(it => !it.is_dir &&
          (!pickerFileFilter || /\.(png|jpe?g|webp|gif|bmp)$/i.test(it.name || it.path || ''))) : [];
        const parent = data.parent || '';
        function draw() {
          const rows = [];
          if (parent && parent !== (data.path || '')) {
            rows.push(h('div', { class: 'picker-item picker-up', title: parent,
              onClick: () => fetchTreeInto(picker, parent) }, '📂 .. 返回上一级'));
          }
          for (const it of dirs) rows.push(h('div', { key: it.path, class: 'picker-item',
            onClick: () => fetchTreeInto(picker, it.path) }, '📁 ' + it.name));
          for (const it of files) rows.push(h('div', { key: it.path, title: it.path,
            class: 'picker-item' + (pickerSel === it.path ? ' sel' : ''),
            onClick: () => { pickerSel = it.path; okBtn.disabled = false; draw(); } }, '📄 ' + it.name));
          if (!dirs.length && !files.length) rows.push(message(pickerMode === 'file' ?
            (pickerFileFilter === 'image' ? '此目录没有图片文件' : '此目录为空') : '无子目录'));
          render(rows, list);
        }
        draw();
      }).catch(function (err) {
        if (picker.dataset.seq !== String(seq)) return;
        render(message('读取失败：' + (err?.message || '无法连接服务'), true), list);
      });
  }

  // ---------- 发送按钮三态：■ 打断 / ↑ 发送 / 淡 ----------
  //
  // 状态只由两个事实决定：**在不在跑** + **输入框有没有字**，
  // 且必须与 submitMessage 的分支一一对应，否则按钮在骗人：
  //   当前视图在跑 && 无字 → 打断   点它发 cancel，本轮中止
  //   当前视图在跑 && 有字 → 发送   此时点它是「转向」：任务继续跑，把这句话插进去
  //   无字 && 空闲    → 变暗   submitMessage 里 raw 为空直接 return，点了什么也不会发生；
  //                             亮着 accent 等于暗示「现在可以发」
  //
  // 早先只看「在跑没在跑」，于是「运行中打了字」显示的是停止方块、点下去却是转向。
  // 单一出口 syncSendBtn()：改运行态或改 input.value 都调它，不各自改 class。
  const form = $('#composer');
  const input = $('#input');
  const stopBtn = $('#wb-stop');
  const workbenchDesktop = window.matchMedia('(min-width: 821px) and (min-height: 521px)');
  workbenchDesktop.addEventListener('change', syncSendBtn);

  function stopCurrentTask() {
    if (!viewRunning() || !wsSend({ type: 'cancel', session_id: sessionID })) return;
    if (!hasModelReplied) showResumeRing();
  }
  stopBtn.addEventListener('click', stopCurrentTask);

  function syncSendBtn() {
    const hasText = !!String(input.value || '').trim();
    // ⚠️ 判据是 viewRunning()（「**当前视图这个会话**在跑」），不是 anyRunning()：
    // 别的会话在后台跑时，当前会话并没有任务在跑，输入框里的字是**新消息**，
    // 点下去必须是发送而不是转向。两者混用就会出现「B 的消息跑进 A」。
    const stop = viewRunning() && !hasText;   // 打断
    const dim = !viewRunning() && !hasText;   // 无事可做
    const desktop = workbenchDesktop.matches;
    let tip;
    if (stop && !desktop) {
      tip = '点击打断';
    } else if (viewRunning()) {
      tip = '发送（转向：任务继续跑，把这句话插进去）';
    } else {
      tip = '发送' + (hasText ? (anyRunning() ? '（另一个会话在跑，这是新消息）' : '') : '（还没有内容）');
    }
    CFGApp.composer({ desktop, running: viewRunning(), stop, dim, hasText, tip });
  }

  // 输入框写值的唯一出口：内容、@提及高亮、发送按钮三态一起更新。
  // 三件事分散到各调用点各写一遍时，漏一处就是「打完字按钮还停在打断态」。
  function setInputValue(v) {
    input.value = v;
    syncInputMirror();
    syncSendBtn();
  }

  // ---------- 编辑重发 ----------
  // 进入编辑态：**就地**把那条用户消息的气泡展开成输入框，右侧是「取消 / 发送」。
  // 不再把文字塞回底部输入框 —— 目标就摆在那儿，改它比在底部另开一处更直观，
  // 也不会让底部输入框在编辑时同时显示同一句话（那是两份一模一样的文本）。
  // 发送时走 edit_user_message（而非普通 user_message），服务端会截断到那条消息、
  // 回退压缩态并（默认）回滚其后的文件改动，然后重跑 —— 新回复覆盖下方旧内容。
  let editing = null; // { back, original, row, bubble, area, nodes } —— 非 null 即处于编辑态

  function isEditing() { return !!editing; }

  // 把某条用户消息的气泡切换成就地编辑态。返回是否成功。
  function openInlineEditor(row, text, back) {
    const bubble = row.querySelector('.bubble');
    if (!bubble) return false;
    render(h('div', { class: 'wb-inline-edit' },
      h('textarea', { class: 'wb-inline-input', rows: 2, defaultValue: text, 'aria-label': '编辑任务目标' }),
      h('div', { class: 'wb-inline-actions' },
        h('button', { type: 'button', class: 'wb-inline-btn', onClick: () => exitEditMode(true) }, '取消'),
        h('button', { type: 'button', class: 'wb-inline-btn primary', onClick: submitEdit,
          title: '发送将丢弃其后的对话与文件改动' }, '发送'))), bubble);
    const editor = bubble.querySelector('.wb-inline-edit');
    const area = editor.querySelector('textarea');
    const sendBtn = editor.querySelector('.primary');
    bubble.classList.add('wb-editing');
    row.classList.add('wb-editing');
    editing = { back: back, original: text, row: row, bubble: bubble, area: area };
    // 编辑期间收起底部输入区：同一句话不在两个地方同时出现。
    document.body.classList.add('wb-editing-message');

    const autoHeight = window.CSS && CSS.supports('field-sizing', 'content');
    function syncEditor() {
      sendBtn.disabled = !area.value.trim();
      if (!autoHeight) {
        area.style.height = 'auto';
        area.style.height = area.scrollHeight + 'px';
      }
    }
    syncEditor();
    area.addEventListener('input', syncEditor);
    area.addEventListener('keydown', function (event) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!sendBtn.disabled) submitEdit(); return; }
      if (event.key === 'Escape') { event.preventDefault(); exitEditMode(true); }
    });
    area.focus({ preventScroll: true });
    editor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // 光标放到末尾，方便直接在原话上修改
    try { area.setSelectionRange(text.length, text.length); } catch (_) {}
    return true;
  }

  function startEditMessage(text, back) {
    if (anyRunning()) { addInfo('正在处理中，请稍后再试'); return; }
    if (!wsReady) { addError('未连接到服务，请稍候重试'); return; }
    if (editing) exitEditMode(false); // 已在编辑另一条：先复位再切过去
    const row = findEditableUserRow(back);
    if (row && openInlineEditor(row, text, back)) return;
    // 找不到对应行（视图与白名单口径漂移）：在消息列末尾就地开一个编辑框，
    // 而不是把文字塞回底部输入框（那里已经不再承担编辑职责）。
    const fallback = document.createElement('div');
    fallback.className = 'msg-user';
    const placeholder = document.createElement('div');
    placeholder.className = 'bubble';
    fallback.appendChild(placeholder);
    ensureCol().appendChild(fallback);
    if (openInlineEditor(fallback, text, back)) editing.temporary = true;
    scrollBottom();
  }

  // 退出编辑态：把气泡恢复成普通展示态。restore 只表示「用户主动取消」。
  function exitEditMode(restore) {
    if (!editing) return;
    const state = editing;
    editing = null;
    if (state.bubble) {
      state.bubble.classList.remove('wb-editing');
      renderUserText(state.bubble, state.original);
    }
    if (state.row) state.row.classList.remove('wb-editing');
    document.body.classList.remove('wb-editing-message');
    if (state.temporary) state.row.remove();
    if (restore) {
      const trigger = state.row.querySelector('.edit-btn');
      (trigger || input).focus({ preventScroll: true });
    }
  }

  // 编辑态下点「发送」：校验后走 edit_user_message。
  function submitEdit() {
    if (!editing) return;
    const text = String(editing.area ? editing.area.value : '').trim();
    if (!text) { addError('编辑后的内容不能为空'); return; }
    if (anyRunning()) { addInfo('正在处理中，请稍后再试'); return; }
    if (!wsReady) { addError('未连接到服务，请稍候重试'); return; }

    const back = editing.back;
    const snap = composerSnapshot();
    // 先把气泡恢复成普通态，再走乐观改写：applyEditInPlace 会就地重写气泡内容，
    // 编辑框留在里面会被一起冲掉。
    exitEditMode(false);
    sendEditRequest(back, text, snap);
  }

  function sendEditRequest(back, text, snap) {
    sending = true;
    // 破坏视图的动作要**最小**且**可回退**：早先的实现先把「被编辑那条连同其后
    // 全部」删掉、再补一条新气泡。只要中途 wsSend 失败、或服务端在 emit edit 之前
    // 就返回错误（back 定位不到消息），那条消息就永远回不来 —— 用户看到的正是
    // 「被编辑的消息直接就没了」。现在改成：只删目标**之后**的节点，目标那条就地
    // 改写，任何失败路径下它都还在；服务端随后补发的 history 快照是权威重建。
    applyEditInPlace(back, text);
    pendingEdit = true;
    if (!wsSend({
      type: 'edit_user_message',
      session_id: snap.session,
      text: text,
      back: back,
      rollback_files: true,
      thinking: thinkingVal
    })) {
      sending = false;
      pendingEdit = false;
      addError('未连接到服务，请稍候重试');
      restoreAfterFailedEdit();
      return;
    }
    lastUserText = text;
    exitEditMode(true);
    composerSnap = false;
    showThinking();
  }

  // pendingEdit：编辑重发已发出、尚未收到服务端权威快照。
  //
  // 它的存在是为了兜住「服务端在截断之前就失败」这条路径 —— 那时既没有 edit 帧
  // 也没有 history 帧，界面停在乐观改动后的状态，与库里的实际历史对不上。
  // 收到 error 且仍 pending 时主动拉一次会话，把视图拉回真相。
  let pendingEdit = false;

  function restoreAfterFailedEdit() {
    if (!sessionID || !wsReady) return;
    wsSend({ type: 'load_session', session_id: sessionID });
  }

  // 找出「倒数第 back 条用户提问」对应的 DOM 行。
  //
  // 计数口径与服务端 nthLastUserQuestionIndex 一致（排除 steer 插话），
  // 与 syncUserEditButtons 共用 userQuestionRows()，避免两处各算一份而漂移。
  function findEditableUserRow(back) {
    const rows = userQuestionRows();
    const i = rows.length - 1 - (Number(back) || 0);
    return (i >= 0 && i < rows.length) ? rows[i] : null;
  }

  // applyEditInPlace 就地改写被编辑那条用户消息，并清掉它之后的全部节点。
  //
  // 找不到目标行时（视图与白名单口径漂移）退回旧的「全删 + 重建一条」，
  // 宁可位置算错也不能让消息凭空消失。
  function applyEditInPlace(back, text) {
    const col = ensureCol();
    const row = findEditableUserRow(back);
    if (!row) {
      truncateAfterEditableMessage(back);
      if (text) addUser(text);
      return;
    }
    let node = row.nextSibling;
    while (node) {
      const next = node.nextSibling;
      node.remove();
      node = next;
    }
    const bubble = row.querySelector('.bubble');
    if (bubble) {
      bubble.dataset.rawText = text;
      renderUserText(bubble, text);
    }
    // 白名单按文本索引，文本变了先摘掉编辑按钮；服务端 checkpoints 到达后会重挂。
    const btn = row.querySelector('.edit-btn');
    if (btn) btn.remove();
    // 清掉流式状态引用（它们指向已被删除的节点）
    resetText();
    reasonEl = null; reasonBuffer = '';
    lastReply = '';
    scrollBottom();
  }

  // 删除界面中「被编辑那条用户消息之后」的全部节点（含那条消息自身的旧气泡，
  // 因为重跑后服务端会把改过的消息重新推出来）。
  // 从后往前扫，遇到第 (back+1) 条**提问**即停 —— 与 back 的语义一致。
  //
  // ⚠️ 只数非 steer 的行：.msg-steer 也是 .msg-user，插话不是提问，
  // 算进去会数错条数（与服务端 isUserQuestion 同一口径）。
  // 注意这是 applyEditInPlace 找不到目标行时的兜底路径，正常不走这里。
  function truncateAfterEditableMessage(back) {
    const col = ensureCol();
    let remaining = (Number(back) || 0) + 1;
    let node = col.lastChild;
    while (node) {
      const prev = node.previousSibling;
      const isUserRow = node.classList && node.classList.contains('msg-user') &&
        !node.classList.contains('msg-steer');
      if (node._wbTool) workbench?.removeTool(node._wbTool.key);
      node.remove();
      if (isUserRow) {
        remaining--;
        if (remaining <= 0) break;
      }
      node = prev;
    }
    // 这些节点已被移除，指向它们的引用必须作废（与 clearViewState 同理）
    resetText();
    reasonEl = null; reasonBuffer = ''; reasonPinned = false;
    resumeRingEl = null;
    lastReply = '';
    scrollBottom();
  }

  // 最近一次收到的检查点列表（回滚菜单的数据源；空数组 = 没有可回滚的步骤）。
  let checkpointSteps = [];
  // 服务端给的「未完成轮次」重试锚点（back；-1 = 上一轮已完整结束，不需要提示）。
  let resumeBack = -1;

  // 重置「当前流式元素」的引用，**不动任何已渲染的节点**。
  //
  // 用在历史被截断（edit 帧）之后：这些引用指向的节点马上会随 history 快照一起
  // 作废，必须先清掉，否则后续事件会去找已经不在文档里的节点（切走→切回最容易触发）。
  //
  // ⚠️ 刻意不在这里清空聊天列：视图交给随后的 history 权威快照重建。
  // 旧实现（beginEditedView）在这里 messagesEl.innerHTML = ''，会把编辑点**之前**
  // 的历史一并抹掉 —— 那正是「操作记录全没了」的来源（2026-09-22 反馈）。
  function resetStreamRefs() {
    resetText();
    reasonEl = null; reasonBuffer = ''; reasonPinned = false;
    thinkingEl = null; retryEl = null; pendingToolEl = null;
    activeTools.clear();
    resumeRingEl = null; // 漏它 → 「继续」圆环在那之后再也挂不出来（showResumeRing 有 ref 守卫）
    subagentCards.clear();
    lastReply = '';
  }

  // ---------- 视图状态复位：清屏类操作只有这两个入口 ----------
  //
  // ⚠️ 为什么要抽出来：早先「清空聊天列」散落在 6 处（新建会话 / 归档会话 / 归档项目 /
  // 删会话 / 删项目 / replayHistory），每处各自列一份要复位的引用。漏一项的代价很隐蔽
  // —— 不抛异常，只是那个元素**从此不再出现**：
  //   漏 thinkingEl     → 归档后再发消息，第一条回复的「等待模型响应」永远不出现
  //                      （showThinking 撞上非空 ref 就静默 return）
  //   漏 activeTools    → 并行工具行的运行态留在已被替换的视图里
  //   漏 resumeRingEl   → 「继续」圆环永久挂不出来（showResumeRing 同款守卫）
  //   漏 retryEl        → 「正在重试」横幅把文字写进已脱离文档的节点
  // 清单式复位天然会漏，所以收敛成单一入口。

  // clearRunVisuals 只复位「本轮运行态」的可视元素，不动消息列与文本节点。
  // 用于 idle / error / busy / ready —— 这些是「一轮结束」或「被新一轮取代」，历史要留着。
  function clearRunVisuals() {
    removeThinking();
    removeRetry();
    removeResumeRing();
    finishToolRows();
    if (pendingToolEl) { pendingToolEl.remove(); pendingToolEl = null; }
    resetSubagentCards();
    // 一轮结束（或被新一轮取代）：末尾那组探索没有下文了，收起来。
    // 期间插队的情况由 ensureCol 里的 syncExploreGroup 负责，两条路径都要收。
    collapseExploreGroup();
  }

  // clearViewState 清空整个聊天列（新建 / 归档 / 删除 / 切会话回放）。
  // opts.keepLastUser：切会话保留 lastUserText（重新生成要用），归档/删除则连它一起清。
  function clearViewState(opts) {
    opts = opts || {};
    messagesEl.innerHTML = '';
    msgCol = null;
    execFold = null;   // 视图重建：旧的折叠块已随 innerHTML 销毁
    // 所有指向「已被 innerHTML='' 销毁的节点」的引用必须一起作废
    resetText();
    reasonEl = null; reasonBuffer = ''; reasonPinned = false;
    thinkingEl = null; retryEl = null; pendingToolEl = null;
    activeTools.clear();
    currentStep = 0;
    resumeRingEl = null;
    exploreGroup = null;        // 探索分组节点也被 innerHTML='' 销毁了，引用一并作废
    exploreUserToggled = false;
    subagentCards.clear();
    lastReply = '';
    optimisticBubble = null; // 视图整个没了，引用一并作废
    if (!opts.keepLastUser) lastUserText = '';
    checkpointSteps = [];
    workbench?.resetTask();
    queueWorkbenchView();
  }

  // 把回滚结果转成一句人话（文件为空时说明「没有需要回退的改动」）。
  function describeRewind(res) {
    if (!res) return '已回滚';
    const n = (res.paths || []).length;
    if (n === 0) return '没有需要回退的文件改动';
    let msg = '已回退 ' + n + ' 个文件的改动';
    if (res.restored) msg += '（还原 ' + res.restored + '）';
    if (res.deleted) msg += '（删除 ' + res.deleted + '）';
    if (res.failed) msg += '，' + res.failed + ' 个失败';
    return msg;
  }

  // 输入框 @提及 蓝色高亮：textarea 自身无法局部着色，靠 .input-mirror 这层
  // 「镜像文字」画字（textarea 文字是 transparent，只留光标）。见 index.html 注释
  // 与 app.css 的「共享排版」块。内容或滚动位置一变就要同步，否则会和真实文字错位。
  const inputMirror = $('#input-mirror');
  function syncInputMirror() {
    // 先按当前内容清理「@文件名」别名表（放在最前面：即使镜像层缺失也要保持别名与输入一致）
    pruneFileAliases(input.value);
    if (!inputMirror) return;
    // 原样渲染（不把路径缩成文件名）：这里就是用户正在编辑的文字
    renderUserText(inputMirror, input.value, { shortenPath: false });
    inputMirror.scrollTop = input.scrollTop;
  }
  input.addEventListener('scroll', syncInputMirror);
  syncInputMirror();
  syncSendBtn();   // 开局就定态：还没跑、输入框是空的 → 变暗

  function pasteFiles(e) {
    const clipboard = e.clipboardData;
    if (!clipboard) return;
    let files = Array.from(clipboard.files || []);
    if (!files.length) {
      files = Array.from(clipboard.items || []).map(function (item) {
        return item.kind === 'file' && typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      }).filter(Boolean);
    }
    if (!files.length) return;
    e.preventDefault();
    if (!workspaceRoot) { addError('还没有选择工作区，请先选择工作区再粘贴文件'); return; }
    if (workspaceChanging || sessionChanging || sending) { addInfo('正在发送或切换，请稍候再粘贴文件'); return; }
    const snap = composerSnapshot();
    const text = clipboard.getData ? clipboard.getData('text/plain') : '';
    if (text) insertIntoInput(text);
    pendingUploads += files.length;
    uploadQueue = uploadQueue.then(async function () {
      for (const file of files) {
        try {
          if (!sameComposer(snap)) continue;
          if (file.size > 20 * 1024 * 1024) throw new Error('单文件不能超过20MiB');
          const body = new FormData();
          body.append('file', file);
          const res = await fetch('/api/upload_file', { method: 'POST', body: body });
          const d = await res.json();
          if (!sameComposer(snap)) continue;
          if (!res.ok || !d.ok || typeof d.staged_path !== 'string' || !d.staged_path) {
            throw new Error(d.error || '上传未返回有效附件路径');
          }
          insertUploadedFile(file.name || d.name || 'image.png', d.staged_path, snap.workspace);
        } catch (err) {
          if (sameComposer(snap)) addError('文件 ' + file.name + ' 上传失败：' + (err.message || '服务不可达'));
        } finally {
          pendingUploads--;
        }
      }
    });
    return uploadQueue;
  }
  input.addEventListener('paste', pasteFiles);

  function insertUploadedFile(name, path, workspace) {
    const base = String(name).replace(/["\r\n]/g, '_');
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    const occupied = new Set(String(input.value).split(MENTION_SPLIT));
    let token = mentionToken(base), n = 2;
    while (fileAlias.has(token) || occupied.has(token)) {
      token = mentionToken(stem + ' (' + n++ + ')' + ext);
    }
    fileAlias.set(token, path);
    uploadAliasWorkspace.set(token, workspace);
    insertIntoInput(token);
  }

  function composerSnapshot() {
    return { epoch: composerEpoch, session: sessionID, workspace: workspaceRoot };
  }

  function sameComposer(snap) {
    return snap.epoch === composerEpoch && snap.session === sessionID &&
      snap.workspace === workspaceRoot && !workspaceChanging && !sessionChanging;
  }

  function fileMentions(text) {
    const out = [];
    String(text).split(MENTION_SPLIT).forEach(function (p, i) {
      if (i % 2 !== 1 || !p || p.length < 2) return;
      const body = mentionBody(p);
      if (/[\\/]/.test(body) || /[^.\s]\.[A-Za-z0-9]{1,16}$/.test(body)) out.push(body);
    });
    return out;
  }

  function attachmentKey(path) {
    let p = String(path).replace(/\\/g, '/');
    if (/^[A-Za-z]:/.test(workspaceRoot)) p = p.toLowerCase();
    let root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (/^[A-Za-z]:/.test(root)) root = root.toLowerCase();
    if (p.indexOf(root + '/') === 0) p = p.slice(root.length + 1);
    return p.replace(/\/+/g, '/').replace(/(^|\/)\.\//g, '$1');
  }

  async function prepareMentions(text, display) {
    const snap = composerSnapshot();
    const notes = [], attachments = [], seen = new Set(), staged = new Map();
    const files = fileMentions(text);
    if (files.length && !workspaceRoot) throw new Error('还没有选择工作区，请先选择工作区');
    for (const f of files) {
      if (!sameComposer(snap)) throw new Error('会话或工作区已切换，请重新发送');
      const key = attachmentKey(f);
      let path = staged.get(key) || f;
      const relative = !/^(?:[\\/]|[A-Za-z]:)/.test(f) && !f.split(/[\\/]/).includes('..');
      if (!staged.has(key) && !insideWorkspace(f) && !relative) {
        const res = await fetch('/api/stage_file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: f })
        });
        const d = await res.json();
        if (!sameComposer(snap)) throw new Error('会话或工作区已切换，请重新发送');
        if (!res.ok || !d.ok || typeof d.staged_path !== 'string' || !d.staged_path) {
          throw new Error('文件暂存失败：' + (d.error || '无有效附件路径'));
        }
        path = d.staged_path;
        staged.set(key, path);
        if (!d.inside) {
          notes.push('已把 ' + d.name + ' 复制到工作区 attachments/，模型将通过副本访问');
        }
      }
      if (path !== f) {
        text = text.split(MENTION_SPLIT).map(function (part, i) {
          return (i % 2 === 1 && mentionBody(part) === f) ? mentionToken(path) : part;
        }).join('');
      }
      const finalKey = attachmentKey(path);
      if (!seen.has(finalKey)) { seen.add(finalKey); attachments.push(path); }
    }
    return { text: text, display: display === undefined ? text : display, notes: notes, attachments: attachments };
  }

  // ---------- 运行中转向（steering）与打断（cancel）----------
  // 转向：任务不换、方向换。指令交给**当前会话**正在跑的循环，在下一个步骤边界
  // 并入上下文，已经产生的工具结果全部保留。
  // 打断：输入框为空时的 Esc / 发送，让循环在边界处收摊。
  //
  // ⚠️ 转向**只对当前会话生效，绝不跨会话**。
  // 曾经的目标是 `runSessionID || sessionID` —— 视图在 B、A 在后台跑时，
  // 用户在 B 里打的字被静默送进 A。症状是「B 的消息出现在 A 里」+
  // 「已把这条指令转向到后台正在运行的任务」。
  // 那个版本还配合「一个连接只有一个 cancel 槽」，等于同连接上无法并行跑两个会话。
  // 现在：会话之间彻底隔离，各自的提问只进各自的会话，各自能并行跑。
  function steerNow() {
    const raw = String(input.value || '').trim();
    if (!raw) return false;
    // 当前视图这个会话没有任务在跑 → 不该走转向，交给调用方按新消息处理。
    if (!viewRunning()) return false;
    const target = sessionID;
    if (!target) { addError('还没有会话，请先发送一条消息'); return true; }
    if (!wsSend({ type: 'steer', session_id: target, text: raw })) {
      addError('未连接到服务，这条转向没发出去');
      return true;
    }
    setInputValue('');   // 转向已发出、输入框清空 → 按钮回到打断态
    addSteer(raw);
    return true;
  }

  function markSteerMerged() {
    const rows = messagesEl.querySelectorAll('.msg-steer');
    const last = rows[rows.length - 1];
    if (last) render(h(Steer, { text: last.querySelector('.bubble').dataset.rawText, merged: true }), last);
  }

  // 转向气泡：与普通用户消息同一角色（模型看到的就是用户插话），
  // 但标注「转向」并说明何时生效，避免用户以为任务被打断了。
  //
  // merged=true 用于**历史回放**：回放出来的插话必然已经并入过上下文
  //（它就在历史里），再写「下一步生效」是错的。
  function addSteer(text, merged) {
    const row = document.createElement('div');
    row.className = 'msg-user msg-steer';
    render(h(Steer, { text, merged }), row);
    ensureCol().appendChild(row);
    scrollBottom();
  }

  async function submitMessage(e, override) {
    e.preventDefault();
    // 编辑态下按发送（含 Shift+Enter / 发送按钮）走编辑重发，而不是普通新消息。
    if (isEditing() && override === undefined) { submitEdit(); return; }
    if (pendingUploads) { addInfo('文件正在上传，请等待上传完成后发送'); return; }
    if (sending) { addInfo('消息正在发送，请勿重复提交'); return; }
    if (workspaceChanging || sessionChanging) { addInfo('正在切换会话或工作区，请稍候'); return; }
    // 转向与打断都**只对当前会话**生效，判据是 viewRunning()（「当前视图这个
    // 会话在跑」）—— 不是「本连接有任务在跑」。别的会话在后台跑时，当前会话
    // 并没有任务，输入框里的字是**新消息**，按正常发送处理，绝不改道。
    if (viewRunning()) {
      if (String(input.value).trim()) { if (steerNow()) return; }
      else { if (!workbenchDesktop.matches) stopCurrentTask(); return; }
    }
    const raw = String(override === undefined ? input.value : override).trim();
    if (!raw) return;
    if (!wsReady) { addError('未连接到服务，请稍候重试'); return; }
    const snap = composerSnapshot();
    const original = input.value;
    const socket = ws;
    sending = true;
    queueWorkbenchView();
    try {
      const outgoing = expandFileAliases(raw);
      const p = await prepareMentions(outgoing, raw);
      if (!sameComposer(snap)) throw new Error('会话或工作区已切换，请重新发送');
      if (override === undefined && input.value !== original) throw new Error('输入已更改，请确认后重新发送');
      if (!wsReady || socket !== ws) throw new Error('连接已更改，请重新发送');
      if (!wsSend({
        type: 'user_message',
        session_id: snap.session,
        text: p.text,
        attachments: p.attachments,
        thinking: thinkingVal
      })) throw new Error('未连接到服务，请稍候重试');
      if (override === undefined) setInputValue('');
      lastUserText = p.text; // 记录供「重新生成」（用发送文本，可直接重放）
      resetPlanActions(); // 新用户消息发出：下一条 @plan 回复完成后可再次弹出选择面板
      composerSnap = false; // 用户主动发出第一句：位置切换要有下放动画
      // 刚发出提问 = 明确想看接下来的回答：无论此前翻到哪，都回到跟随态。
      // 否则用户上翻看完历史后发问，视口会停在原地、看不到任何回复，像是「没反应」。
      followTail = true;
      // 气泡显示 p.display（= 用户原本输入的样子，@文件名 保持蓝色），
      // 模型拿到的仍是 p.text（真实路径 / attachments 暂存路径）——显示与发送分离。
      addUser(p.display);
      p.notes.forEach(function (n) { addInfo(n); });
      // 记下这条乐观气泡：服务端若在**落盘之前**就失败（另一标签页占着同一会话的
      // 运行权 15 秒、或会话已不存在），它不会被写进历史，却会留在界面上。
      // 幻影 .msg-user 会让 userQuestionRows() 多一条 → back = total-1-i 与服务端的
      // EditableUserMessages 错开一位 → ✎ 按钮改错消息（同一类错位修过一次）。
      optimisticBubble = lastAddedUserRow();
      // 不等服务端 busy 往返：用户消息发出后，模型尚未回复的空窗立即显示提示。
      showThinking();
    } catch (err) {
      sending = false;
      addError('发送失败：' + (err.message || '服务不可达'));
      queueWorkbenchView();
    }
  }
  form.addEventListener('submit', submitMessage);

  // Enter 换行，Ctrl+Enter 和原有 Shift+Enter 均可发送。
  input.addEventListener('keydown', function (e) {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === 'ArrowUp' && !input.value && !isEditing() && !viewRunning() && editableBacks.has(0)) {
      const last = lastAddedUserRow();
      const bubble = last && last.querySelector('.bubble');
      if (bubble) {
        e.preventDefault();
        startEditMessage(bubble.dataset.rawText || '', 0);
      }
    }
  });

  // ---------- 输入框 @ 提及：技能 + 插件 ----------
  // 输入末尾输入「@」弹出选择面板（输入框上方内联面板，非浏览器弹窗），分两组：
  //   · 技能：@技能名 → 服务端把该 SKILL.md 正文注入当轮（pkg/agent/skills.go 的 skillMatches）
  //   · 插件：@插件名 → 提示模型调用该插件注册的工具（MCP 工具以「插件名.工具名」注册）
  // 数据在每次「新打开」@ 面板时拉一次并缓存（/api/skills + /api/plugins + /api/config 的
  // 工具表），随后按输入内容本地过滤 —— 不再每敲一个字符就打一轮接口。
  // 方向键选择、Enter/点击 选中，把 @名称 插入输入框；Esc 关闭。
  let atPop = null, atItems = [], atIdx = 0, atStart = -1;
  let atData = null, atLoading = false, atLoadedFor = -1;
  function closeAtPop() {
    if (atPop) { atPop.remove(); atPop = null; }
    atItems = []; atIdx = 0; atStart = -1;
  }
  // 光标前最近的 @（@后只跟过滤字符）→ {start, filter}；不在 @ 语境返回 null
  function atContext() {
    const pos = input.selectionStart;
    const m = input.value.slice(0, pos).match(/@([A-Za-z0-9_\-\u4e00-\u9fa5]*)$/);
    return m ? { start: pos - m[0].length, filter: m[1] || '' } : null;
  }
  // 拉技能 + 内置插件（不含 MCP 服务），供 @ 提及面板展示（显示名 + 简要介绍）。
  function loadAtData() {
    if (atData || atLoading) return;
    atLoading = true;
    Promise.all([
      fetch('/api/skills').then(function (r) { return r.json(); }).catch(function () { return {}; }),
      fetch('/api/builtin-plugins').then(function (r) { return r.json(); }).catch(function () { return {}; })
    ]).then(function (res) {
      atLoading = false;
      const skills = ((res[0] || {}).items || []).filter(function (sk) { return sk.enabled; });
      const builtins = ((res[1] || {}).items || []).filter(function (p) { return p.enabled; });
      atData = {
        // 技能：显示名 display_name（缺省回退 name），简介 description
        skills: skills.map(function (sk) {
          return { name: sk.name, display_name: sk.display_name || sk.name, description: sk.description || '', builtin: false };
        }),
        // 内置插件（Plan 等）：显示名 name，简介 purpose + when_to_use 首句
        plugins: builtins.map(function (p) {
          return { builtin: true, id: p.id, name: p.name, description: p.purpose || p.when_to_use || '', enabled: true };
        })
      };
      // 数据回来时用户可能已经改了输入：以当前光标处的 @ 语境为准
      const cur = atContext();
      if (cur) { atStart = cur.start; drawAtPop(cur.filter); }
    });
  }
  function drawAtPop(filter) {
    if (!atData) return;
    const q = (filter || '').toLowerCase();
    const hit = function (d) { return !q || (d + '').toLowerCase().indexOf(q) >= 0; };
    const skills = atData.skills.filter(function (sk) {
      return hit(sk.display_name + ' ' + sk.name + ' ' + sk.description);
    });
    const plugins = atData.plugins.filter(function (p) {
      return hit(p.name + ' ' + p.description);
    });
    const canBrowse = !!workspaceRoot && hit('选择项目文件 路径');
    const tasks = workspaceRoot ? sessionsCache.filter(function (session) {
      return session.id !== sessionID && session.workspace === workspaceRoot && session.message_count &&
        !runningSessions.has(session.id) && hit('任务 ' + session.title);
    }).slice(0, 5) : [];
    if (!skills.length && !plugins.length && !canBrowse && !tasks.length) {
      closeAtPop();
      if (q) return; // 过滤没命中：直接收起
      // 一条都没有：给提示（否则用户会以为 @ 坏了）
      atPop = document.createElement('div');
      atPop.className = 'at-skill-pop';
      render(h('div', { class: 'at-empty' }, '当前没有可引用的技能、文件或任务。'), atPop);
      atAnchor().appendChild(atPop);
      return;
    }
    atItems = [];
    atIdx = 0;
    if (!atPop) {
      atPop = document.createElement('div');
      atPop.className = 'at-skill-pop';
      atAnchor().appendChild(atPop);
    }
    const rows = [h('div', { class: 'at-title' }, '引用项目内容（↑↓ 选择，Enter 确认）')];
    function addGroup(text) {
      rows.push(h('div', { class: 'at-group' }, text));
    }
    function addRow(display, desc, meta) {
      const idx = atItems.length;
      atItems.push({ ...meta, name: display, builtin: meta.kind === 'builtin' });
      rows.push(h('button', { type: 'button', 'data-idx': idx,
        class: meta.disabled ? 'at-disabled' : '', onClick: () => pickAtItem(idx) },
        display, desc && h('span', { class: 'sk-desc-inline' }, desc),
        meta.note && h('span', { class: 'at-tools' }, meta.note)));
    }
    if (canBrowse) {
      addGroup('文件');
      addRow('选择项目文件', '', { type: 'file', note: '浏览目录' });
    }
    if (skills.length) {
      addGroup('技能');
      skills.forEach(function (sk) {
        addRow(sk.display_name || sk.name, sk.description, { kind: 'skill', token: sk.name, display: sk.display_name });
      });
    }
    if (plugins.length) {
      addGroup('内置插件');
      plugins.forEach(function (p) {
        addRow(p.name, p.description, { kind: 'builtin', id: p.id || '', note: '@提及即触发', display: p.name });
      });
    }
    if (tasks.length) {
      addGroup('最近任务');
      tasks.forEach(function (task) {
        addRow(task.title || '未命名任务', '', { type: 'task', sessionID: task.id, note: '引用最近结论' });
      });
    }
    render(rows, atPop);
    highlightAt();
  }
  // 面板锚定到输入框上方（composer 内）
  function atAnchor() {
    const a = input.closest('#composer') || input.parentElement;
    a.style.position = a.style.position || 'relative';
    return a;
  }
  function highlightAt() {
    if (!atPop) return;
    atPop.querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('sel', Number(b.dataset.idx) === atIdx);
    });
    const sel = atPop.querySelector('button.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }
  function pickAtItem(i) {
    const it = atItems[i];
    if (!it) { closeAtPop(); return; }
    const start = atStart;
    const end = input.selectionStart;
    if (it.type === 'file') {
      setInputValue(input.value.slice(0, start) + input.value.slice(end));
      input.setSelectionRange(start, start);
      closeAtPop();
      $('#more-browse-workspace').click();
      return;
    }
    if (it.type === 'task') {
      closeAtPop();
      insertTaskReference(it, start, end);
      return;
    }
    // 内置插件插入 @id（@plan），技能插入 @slug（@codeforge-build），其余回退显示名
    const token = it.builtin ? it.id : (it.token || it.name);
    const before = input.value.slice(0, atStart);
    const after = input.value.slice(input.selectionStart);
    setInputValue(before + '@' + token + ' ' + after);
    closeAtPop();
    input.focus();
    const pos = (before + '@' + token + ' ').length;
    input.setSelectionRange(pos, pos);
  }

  async function insertTaskReference(item, start, end) {
    const snap = composerSnapshot();
    const draft = input.value;
    const response = await api('/api/sessions?' + new URLSearchParams({ id: item.sessionID }));
    if (!sameComposer(snap) || draft !== input.value) return;
    const session = response.ok ? response.data.session : null;
    if (!session || (session.Workspace || session.workspace) !== snap.workspace) {
      showBanner('无法读取该项目中的任务。', 'error');
      return;
    }
    const messages = session.Messages || session.messages || [];
    let conclusion = '';
    for (let i = messages.length - 1; i >= 0 && !conclusion; i--) {
      const message = messages[i];
      if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
      if (message.content.some(block => block.type === 'tool_use')) continue;
      conclusion = message.content.filter(block => block.type === 'text').map(block => block.text || '').join('\n').trim();
    }
    if (!conclusion) { showBanner('该任务还没有可以引用的结论。', 'info'); return; }
    const cap = 1200;
    const citation = '\n【任务引用 · ' + item.name + '】\n' + conclusion.slice(0, cap) + (conclusion.length > cap ? '…' : '') + '\n';
    setInputValue(draft.slice(0, start) + citation + draft.slice(end));
    input.focus();
    input.setSelectionRange(start + citation.length, start + citation.length);
  }
  input.addEventListener('input', function () {
    syncInputMirror(); // 内容一变就重画 @提及 高亮
    syncSendBtn();    // 有没有字决定按钮是「发送」还是变暗
    const cur = atContext();
    if (!cur) { closeAtPop(); atLoadedFor = -1; return; }
    atStart = cur.start;
    // 换了一处新的 @ → 重新拉一次（刚配好的插件能立刻出现）；同一处 @ 内只本地过滤
    if (atLoadedFor !== cur.start) { atLoadedFor = cur.start; atData = null; }
    if (!atData) { loadAtData(); return; }
    drawAtPop(cur.filter);
  });
  input.addEventListener('keydown', function (e) {
    if (!atPop || e.defaultPrevented) return;
    if (!atItems.length) return; // 只有提示行，不参与上下键
    if (e.key === 'ArrowDown') { e.preventDefault(); atIdx = (atIdx + 1) % atItems.length; highlightAt(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); atIdx = (atIdx - 1 + atItems.length) % atItems.length; highlightAt(); }
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pickAtItem(atIdx); }
    else if (e.key === 'Escape') { e.preventDefault(); closeAtPop(); }
  });
  input.addEventListener('blur', function () {
    // 延迟关闭：给点击面板项留时间
    setTimeout(closeAtPop, 150);
  });

  // ---------- ＋ 更多菜单：添加文件 / Skills和技能（右展） ----------
  // 点 ＋ → 图标变 ✕ 并向上弹出菜单；再点一次、点别处或按 Esc 收起并复位图标。
  //   · 添加文件：Windows 走资源管理器「打开文件」对话框；Linux/Termux 走内置选择器（文件模式）。
  //     选中后把绝对路径插到输入框光标处。
  //   · Skills和技能：向右展开两类东西 —— 工作区已加载的技能（点选插 @技能名，
  //     服务端据此把该 SKILL.md 正文注入当轮）+ 内置插件（点选插 @插件 id，触发词）。
  //     菜单名写全是因为它确实两类都列，写成「Skills」会让人以为只有 SKILL.md。
  const moreBtn = $('#more-btn');
  const morePop = $('#more-pop');
  const moreSkillsBtn = $('#more-skills');
  const moreSkillsPop = $('#more-skills-pop');
  let moreOpen = false;
  // 图标不换字符：加号靠 CSS 旋转 45° 变成叉号（见 #more-btn.open svg），这样才有过渡
  function syncMoreIcon(visible) {
    moreOpen = visible;
    moreBtn.classList.toggle('open', visible);
    moreBtn.title = visible ? '收起' : '更多';
    if (!visible) moreSkillsPop.classList.add('hidden');
  }
  function setMoreOpen(open) {
    if (open) {
      closeAllPops(morePop); // 打开时顺手收起权限/模型弹层（沿用全局机制）
      morePop.classList.remove('leaving', 'hidden');
    } else {
      hideWithAnim(morePop);
      moreSkillsPop.classList.add('hidden');
    }
    syncMoreIcon(open);
  }
  // 图标状态跟着弹层的**实际**显隐走：别的路径关掉它时（点空白处的 closeAllPops、
  // 打开权限/模型弹层）也能同步，否则图标会停在 ✕ 而菜单已经没了，下次点还要按两下。
  new MutationObserver(function () {
    const visible = !morePop.classList.contains('hidden') && !morePop.classList.contains('leaving');
    if (visible !== moreOpen) syncMoreIcon(visible);
  }).observe(morePop, { attributes: true, attributeFilter: ['class'] });
  moreBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    setMoreOpen(morePop.classList.contains('hidden') && !morePop.classList.contains('leaving'));
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && moreOpen) setMoreOpen(false);
  });

  // 把文本插到输入框光标处（前面缺空格就补一个，末尾统一补空格便于继续输入）
  function insertIntoInput(text) {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos);
    const after = input.value.slice(pos);
    const sep = (before && !/\s$/.test(before)) ? ' ' : '';
    const ins = text + ' ';
    setInputValue(before + sep + ins + after);
    const np = (before + sep + ins).length;
    input.focus();
    input.setSelectionRange(np, np);
  }
  // 路径是否落在工作区内（代理默认只能读工作区内的文件）
  function insideWorkspace(p) {
    const norm = function (s) { return String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); };
    const root = norm(workspaceRoot);
    const f = norm(p);
    return !!root && (f === root || f.indexOf(root + '/') === 0);
  }
  // ＋添加文件 /「当前目录的文件」：输入框里只放「@文件名」（蓝色高亮），
  // 完整路径记进别名表，发送前由 expandFileAliases() 展开 —— 输入区保持干净，
  // 模型那边拿到的仍是可读的完整路径。文件名含空白时用 `@"名字"` 形式
  //（提及语法以空白分隔，不加引号会被切成两段）。
  // 输入框里已经不存在的 token → 别名一并清掉。否则删掉提及后又手打一个同名 token 时，
  // 会被上一次的旧路径悄悄劫持（输入框显示 A、实际发出去 B）。
  function pruneFileAliases(text) {
    if (!fileAlias.size) return;
    const alive = new Set(String(text).split(MENTION_SPLIT));
    fileAlias.forEach(function (_, tok) {
      if (!alive.has(tok)) { fileAlias.delete(tok); uploadAliasWorkspace.delete(tok); }
    });
  }
  function mentionToken(name) {
    return /[\s"@]/.test(name) ? '@"' + name + '"' : '@' + name;
  }
  // 把输入框里的「@文件名」别名展开成真实路径；没有别名的 token 原样保留
  //（例如用户手打的 @技能名 / @完整路径）。
  // ⚠️ 展开后必须重新按 mentionToken 的规则加引号：真实路径可能含空白
  //（`C:\...\新建 文本文档.txt`），裸着写回去会被 MENTION_SPLIT / fileMentions
  // 在空格处切断，暂存出一个不存在的路径。
  function expandFileAliases(text) {
    if (!fileAlias.size) return text;
    return String(text).split(MENTION_SPLIT).map(function (part) {
      if (uploadAliasWorkspace.has(part) && uploadAliasWorkspace.get(part) !== workspaceRoot) {
        throw new Error('附件属于其他工作区，请重新粘贴文件');
      }
      const real = fileAlias.get(part);
      return real ? mentionToken(real) : part;
    }).join('');
  }
  // 为某个文件挑一个不冲突的提及 token：优先只用文件名（满足「只显示文件名」），
  // 只有当该 token 已被**另一个**文件占用时，才逐级多带父目录（如 @b/hello.html）。
  // 否则两个同名文件会互相顶掉 —— 输入框看着是两份，实际都指向后选的那个。
  function mentionTokenFor(fullPath) {
    const segs = String(fullPath).replace(/[\\/]+$/, '').split(/[\\/]/);
    for (let take = 1; take <= segs.length; take++) {
      const tok = mentionToken(segs.slice(-take).join('/'));
      const exist = fileAlias.get(tok);
      if (!exist || exist === fullPath) return tok;
    }
    return mentionToken(segs.join('/'));
  }
  function insertPickedFile(p) {
    const name = String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
    const token = mentionTokenFor(p);
    fileAlias.set(token, p);
    insertIntoInput(token);
    if (workspaceRoot && !insideWorkspace(p)) {
      addInfo('已插入工作区外的文件 ' + name + '（代理默认只能读工作区内的文件，需要时可在设置里放开工作区边界）');
    }
  }
  document.getElementById('more-add-file').addEventListener('click', function () {
    setMoreOpen(false);
    fetch('/api/pick_file', { method: 'POST' })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
      .then(function (res) {
        if (res.status !== 200) { addError(res.data.error || '打开文件选择器失败'); return; }
        if (res.data.builtin) {
          // Linux/Termux 等：内置选择器（文件模式），起始目录由服务端按平台决定
          openBuiltinPicker(res.data.start_path || '', 'file', insertPickedFile);
        } else if (res.data.ok && res.data.path) {
          insertPickedFile(res.data.path); // Windows 资源管理器对话框选中
        }
        // res.data.ok === false：用户在系统对话框点了取消，无需任何动作
      })
      .catch(function () { openBuiltinPicker('', 'file', insertPickedFile); });
  });

  // 当前目录的文件：内置选择器（文件模式），起点 = 工作区根。
  // 与「添加文件」的区别：不弹系统对话框，直接浏览工作区树（所有平台一致），
  // 选中后同样以 @文件 路径插入输入框。
  document.getElementById('more-browse-workspace').addEventListener('click', function () {
    setMoreOpen(false);
    if (!workspaceRoot) {
      addInfo('还没有选择工作区：请先在左上角选择工作区，再浏览当前目录的文件');
      return;
    }
    openBuiltinPicker(workspaceRoot, 'file', insertPickedFile);
  });

  // Skills和技能 二级菜单：每次展开都重新拉一次（刚建的技能能立刻出现）
  function renderMoreSkills() {
    Promise.all([
      fetch('/api/skills').then(function (r) { return r.json(); }).catch(function () { return {}; }),
      fetch('/api/builtin-plugins').then(function (r) { return r.json(); }).catch(function () { return {}; })
    ]).then(function (res) {
      const skills = ((res[0] || {}).items || []).filter(function (sk) { return sk.enabled; });
      // 内置插件（Plan 等）也在此列出：点击插入 @id（触发词）
      const builtins = ((res[1] || {}).items || []).filter(function (p) { return p.enabled; })
        .map(function (p) {
          const tok = (Array.isArray(p.triggers) && p.triggers.length) ? p.triggers[0] : ('@' + p.id);
          return { name: p.name, desc: p.purpose || p.when_to_use || '', at: tok };
        });
      const choices = skills.map(sk => {
        const reqArgs = (sk.args || []).filter(a => a?.required && a.name).map(a => a.name + '=');
        return { name: sk.display_name || sk.name, desc: sk.description, at: ['@' + sk.name, ...reqArgs].join(' ') };
      }).concat(builtins);
      render(choices.length ? choices.map(item => h('button', {
        type: 'button', class: 'pop-opt more-sub-item',
        onClick: e => { e.stopPropagation(); setMoreOpen(false); insertIntoInput(item.at); }
      }, item.name, item.desc && h('span', { class: 'sk-desc-inline' }, item.desc))) :
        h('div', { class: 'more-sub-empty' }, '还没有已加载的技能或内置插件'), moreSkillsPop);
    }).catch(function () {});
  }
  moreSkillsBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    const willShow = moreSkillsPop.classList.contains('hidden');
    if (willShow) renderMoreSkills();
    moreSkillsPop.classList.toggle('hidden', !willShow);
  });

  // ---------- 滚动条向上翻历史 → 输入卡片折叠；向下回底部 → 弹回 ----------
  // 同一个 scroll 回调里顺带维护两件与「当前位置」有关的事：
  //   ① followTail：用户主动上滚就停止自动跟随，滚回底部附近就恢复。
  //      没有这一条，「向上翻历史」会被不断追加的内容拽回底部 —— 翻不上去。
  //   ② 右下角「回到底部」箭头的显隐。
  const composerWrap = $('#composer-wrap');
  let composerHide = 0;          // 当前下移像素（0 = 完全显示）
  let lastMsgScroll = messagesEl.scrollTop;

  messagesEl.addEventListener('scroll', function () {
    const st = messagesEl.scrollTop;
    const delta = st - lastMsgScroll;
    lastMsgScroll = st;
    // 是否仍在跟随最新内容：用「是否贴近底部」判定，而不是靠滚动方向。
    // 方向判定会被「内容增长把 scrollTop 顶大」误认成用户在向下滚。
    followTail = isNearBottom();
    syncToBottomBtn();
    if (composerCentered) return; // 居中态（无消息，无可滚动内容）不参与折叠
    // 最大位移 = 卡片自身高度 + 底部间隙（7vh），滑过即完全不可见
    const max = composerWrap.offsetHeight + visibleViewportHeight() * 0.07 + 10;
    if (delta !== 0) {
      // 折叠与收回**对称**：上翻按滚动量藏，下滚同样按滚动量露。
      //
      // 早先只要 delta > 0 就整块弹回（composerHide = 0）：往回滑 1px 输入框就整个
      // 跳出来。卡片位移量远大于那点滚动量，视觉上是「弹」而不是「滑」，
      // 翻历史看到一半、想确认某句话时输入框就糊在内容上。
      composerHide = Math.max(0, Math.min(max, composerHide - delta));
    }
    // 只有滑到最底部才**完全**弹出；中途往下滚只是收回一部分。
    // 判定复用 isNearBottom()（跟随态），不再另写一个 < 80 的魔数 ——
    // 那个 80 与 FOLLOW_NEAR_BOTTOM 同值，两处各写一份，改一处就漂了。
    if (followTail) composerHide = 0;
    composerWrap.style.transform = 'translateX(-50%)' +
      (composerHide ? ' translateY(' + Math.round(composerHide) + 'px)' : '');

    // 透明档下同步「消息列底部淡出带」的高度（app.css 的 #messages mask 读它）。
    //
    // 为什么必须跟着 composerHide 走：卡片收起时它已经滑下去了，
    // 若遮罩还是满高，底部就糊着一条无意义的淡出带 ——
    // 表现为「向上翻历史时，靠近屏幕底部的文字凭空消失」。
    //
    // 24px 是渐变过渡带：不留它字会被硬切在半途，看着像渲染错误。
    // Math.max(0, …) 防收起到底时算出负高度（那会让渐变两端颠倒、整列反色）。
    const maskH = Math.max(0,
      Math.round(composerWrap.offsetHeight + visibleViewportHeight() * 0.05 + 24 - composerHide));
    document.documentElement.style.setProperty('--composer-mask-h', maskH + 'px');
  });
  // 聚焦输入框时恢复显示
  input.addEventListener('focus', function () {
    if (composerHide !== 0) {
      composerHide = 0;
      composerWrap.style.transform = 'translateX(-50%)';
    }
  });

  // ---------- 空对话居中 / 有对话下放 ----------
  // 消息区一条记录都没有（新建项目、新建会话、归档/删除后回到空态、空会话回放）时，
  // 输入卡片在主对话栏内上下左右居中；用户发出第一句话（或载入有历史的会话）后，
  // 摘掉 .composer-centered 让卡片下放回底部常态。位置全部由 CSS 决定，这里只切类。
  let composerCentered = false;
  let composerSnap = true;   // 本次修正直接落位（无过渡）：页面加载后自动回放历史时用
  function syncComposerMode() {
    const empty = messagesEl.childElementCount === 0;
    // 视图清空（新建会话 / 归档 / 删除 / 切回空会话）一律回到跟随态：
    // 这里是最集中的一处，上面每个清空 messagesEl 的分支都会走到，不必逐个补。
    if (empty) {
      followTail = true;
      syncToBottomBtn();
    }
    queueWorkbenchView();
    syncComposerCtxRingLayout();
    if (empty === composerCentered) return;
    composerCentered = empty;
    const snap = composerSnap;
    composerSnap = false;
    if (snap) composerWrap.classList.add('composer-no-anim');
    composerWrap.classList.toggle('composer-centered', empty);
    if (empty) {
      // 居中态：清掉内联 transform，让样式类的平移生效；同时退出滚动折叠
      composerHide = 0;
      composerWrap.style.transform = '';
    } else {
      composerWrap.style.transform = 'translateX(-50%)';
    }
    if (snap) {
      // 落位完成即摘掉免动画类，后续切换（用户发第一句话）恢复平滑过渡
      requestAnimationFrame(function () { composerWrap.classList.remove('composer-no-anim'); });
    }
  }
  syncComposerMode(); // 首次进入（尚未选会话）即居中

  // ---------- 设置：左导航 + 右内容（皮肤即时应用） ----------
  const settingsOverlay = $('#settings-overlay');
  const openSettingsBtn = $('#open-settings');
  document.getElementById('open-archived-btn')?.addEventListener('click', () => openSettingsToPage('archived'));

  // 「任务完成通知」开关：读服务端当前偏好并回填；切换时写回并落盘 config/local.yaml。
  function refreshNotifySwitch() {
    var el = document.getElementById('settings-notify');
    if (!el) return;
    fetch('/api/notify').then(function (r) { return r.json(); }).then(function (d) {
      el.checked = d.enabled !== false;
    }).catch(function () { /* 读取失败保持原状 */ });
  }
  (function bindNotifySwitch() {
    var el = document.getElementById('settings-notify');
    if (!el) return;
    el.addEventListener('change', function () {
      var want = el.checked;
      el.disabled = true;
      fetch('/api/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: want })
      }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) { el.checked = !want; addError('通知设置保存失败：' + (res.d.error || '未知错误')); }
        })
        .catch(function () { el.checked = !want; addError('通知设置保存失败（服务不可达）'); })
        .then(function () { el.disabled = false; });
    });
  })();
  // 「思考强度档位（全局默认）」与单模型覆盖共用的 8 档定义（首字母大写）。
  const ALL_THINKING_STEPS = [
    { value: 'disable', label: 'Disable' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Xhigh' },
    { value: 'max', label: 'Max' },
    { value: 'ultra', label: 'Ultra' }
  ];
  function buildThinkingLevelsPicker(initialLevels, opts = {}) {
    const selected = new Set(Array.isArray(initialLevels) ? initialLevels : []);
    const node = document.createElement('div');
    node.className = 'thinking-levels-bar';
    const get = () => ALL_THINKING_STEPS.map(s => s.value).filter(v => selected.has(v));
    function change(value) {
      if (value === undefined) selected.clear();
      else if (selected.has(value)) selected.delete(value);
      else selected.add(value);
      sync();
      opts.onChange?.(get());
    }
    function sync() {
      render(h(preact.Fragment, null,
        ALL_THINKING_STEPS.map(({ value, label }) => h('button', {
          type: 'button', key: value, class: 'tl-chip' + (selected.has(value) ? ' active' : ''),
          'data-level': value, 'aria-pressed': String(selected.has(value)), onClick: () => change(value)
        }, label)),
        opts.allowInherit && h('button', { type: 'button', class: 'tl-reset', hidden: !selected.size,
          onClick: () => change() }, '恢复跟随全局'),
        opts.allowInherit && h('div', { class: 'tl-hint' }, selected.size ?
          '当前模型独立覆盖：仅显示已选 ' + selected.size + ' 档' :
          '当前跟随全局默认档位（勾选任意档位即可为本模型单独覆盖）')), node);
    }
    sync();
    return { node, get };
  }
  function refreshThinkingLevelsForm() {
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
              if (d.config && d.config.thinking) defaultThinkingSpec = d.config.thinking;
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
  // 「工具调用轮数」卡片：回填服务端当前值，保存时 POST /api/config（热生效 + 落盘）。
  function refreshMaxStepsForm() {
    fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
      var el = document.getElementById('max-steps');
      if (el) { el.value = cfg.max_steps > 0 ? cfg.max_steps : 500; }
    }).catch(function () { /* 读取失败保持默认 */ });
  }
  (function bindMaxStepsForm() {
    var btn = document.getElementById('max-steps-save');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var v = Math.max(1, Number(document.getElementById('max-steps').value) || 500);
      var result = document.getElementById('max-steps-result');
      btn.disabled = true;
      if (result) { result.textContent = '保存中…'; result.style.color = ''; }
      fetch('/api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_steps: v })
      }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (result) {
            if (res.ok) { result.textContent = '已保存'; result.style.color = 'var(--accent, #4c9aff)'; }
            else { result.textContent = res.d.error || '保存失败'; result.style.color = ''; }
          }
          if (!res.ok) addError('轮数设置保存失败：' + (res.d.error || '未知错误'));
        })
        .catch(function () {
          if (result) { result.textContent = '服务不可达'; result.style.color = ''; }
          addError('轮数设置保存失败（服务不可达）');
        })
        .then(function () { btn.disabled = false; });
    });
  })();
  // 「请求重试」卡片：回填服务端当前策略，保存时 POST /api/config（热生效 + 落盘）。
  function refreshRetryForm() {
    fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
      var a = document.getElementById('retry-attempts');
      var m = document.getElementById('retry-mode');
      var i = document.getElementById('retry-interval');
      if (!a || !m || !i) return;
      a.value = cfg.retry_max_attempts || 5;
      m.value = cfg.retry_mode === 'fixed' ? 'fixed' : 'backoff';
      i.value = cfg.retry_interval_sec > 0 ? cfg.retry_interval_sec : 1;
    }).catch(function () { /* 读取失败保持默认 */ });
  }
  (function bindRetryForm() {
    var btn = document.getElementById('retry-save');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var attempts = Math.max(1, Math.min(15, Number(document.getElementById('retry-attempts').value) || 5));
      var interval = Math.max(1, Math.min(60, Number(document.getElementById('retry-interval').value) || 1));
      var mode = document.getElementById('retry-mode').value;
      var result = document.getElementById('retry-result');
      btn.disabled = true;
      if (result) { result.textContent = '保存中…'; result.style.color = ''; }
      fetch('/api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          retry_max_attempts: attempts,
          retry_mode: mode,
          retry_interval_sec: interval
        })
      }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (result) {
            if (res.ok) { result.textContent = '已保存'; result.style.color = 'var(--accent, #4c9aff)'; }
            else { result.textContent = res.d.error || '保存失败'; result.style.color = ''; }
          }
          if (!res.ok) addError('重试设置保存失败：' + (res.d.error || '未知错误'));
        })
        .catch(function () {
          if (result) { result.textContent = '服务不可达'; result.style.color = ''; }
          addError('重试设置保存失败（服务不可达）');
        })
        .then(function () { btn.disabled = false; });
    });
  })();
  openSettingsBtn.addEventListener('click', function () {
    // 常规页信息回填
    fetch('/api/workspace').then(function (r) { return r.json(); }).then(function (d) {
      var el = document.getElementById('settings-workdir');
      if (el) { el.textContent = d.root || '--'; el.title = d.root || ''; }
    });
    var mEl = document.getElementById('settings-model');
    if (mEl) { mEl.textContent = modelName || model || '--'; mEl.title = model || ''; }
    refreshNotifySwitch();
    refreshRetryForm();
    refreshMaxStepsForm();
    refreshThinkingLevelsForm();
    loadCostPanel();
    settingsOverlay.classList.remove('leaving', 'hidden');
  });
  settingsOverlay.addEventListener('click', function (e) {
    if (e.target === settingsOverlay) hideWithAnim(settingsOverlay); // 点空白关闭（窗口化时）
  });
  // 设置 → 常规 → 界面：刷新当前页面。
  //
  // 定位成「自救出口」：界面显示异常（样式错乱、弹层卡住、WS 事件没处理）时
  // 不用去猜该重启服务还是该清缓存。资源是 no-store（server.go 对静态资源设的），
  // 所以普通 reload 一定拿到当前二进制内嵌的那份 ui.js / app.css。
  //
  // ⚠️ 必须在任一任务在跑时先确认：连接一断，服务端就取消那一轮。
  // 已经改过的文件不会回退（回退只有「回滚 / 编辑重发」两条显式入口才会做），
  // 但这一轮模型的工作就此中断 —— 值得先问一句。
  (function bindReloadPage() {
    const btn = document.getElementById('reload-page');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (anyRunning()) {
        const where = viewRunning() ? '当前会话' : '另一个会话';
        if (!confirm('当前' + where + '还有任务在运行。\n刷新会断开连接并打断这一轮'
          + '（已改过的文件不会回退）。\n\n仍要刷新吗？')) return;
      }
      if (pendingUploads) {
        if (!confirm('还有文件正在上传，刷新会中断上传。\n\n仍要刷新吗？')) return;
      }
      location.reload();
    });
  })();
  // 「返回工作区」：左上角首项，退出设置（全屏下点空白不可达，这里是主出口）
  document.getElementById('nav-back').addEventListener('click', function () {
    hideWithAnim(settingsOverlay);
  });
  // Esc 退出设置
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !settingsOverlay.classList.contains('hidden')) {
      hideWithAnim(settingsOverlay);
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || $('dialog[open]')) return;
    if (['settings-overlay', 'newproj-overlay', 'termux-overlay', 'picker-overlay', 'search-overlay']
      .some(function (id) {
        const el = document.getElementById(id);
        return el && !el.classList.contains('hidden');
      })) return;
    if (atPop || moreOpen || $('.popup:not(.hidden)')) {
      closeAtPop();
      if (moreOpen) setMoreOpen(false);
      closeAllPops(null);
      e.preventDefault();
      return;
    }
    if (workbench?.closeInspector()) { e.preventDefault(); return; }
    if (!viewRunning()) return;
    e.preventDefault();
    stopCurrentTask();
  });
  settingsOverlay.querySelectorAll('.nav-item[data-page]').forEach(item => {
    item.addEventListener('click', () => CFGApp.navigate(item.dataset.page));
  });
  // ---------- 输入框外观：黑 / 白 / 透明（显式选择保存在 localStorage） ----------
  //
  // 只切 class，不碰 inline style：外观是 CSS 里按 .cbox-* 重映射主题变量实现的
  // （见 app.css 的「输入框外观」段），JS 这边没有第二份真相。
  //
  // 白名单而非黑名单：localStorage 是用户可改的，存了别的东西时
  // 落回默认值，而不是给 #composer 挂一个未知的 class。
  const CBOX_STYLES = ['black', 'white', 'clear'];
  const CBOX_DEFAULT = 'white';
  function applyComposerBox(v) {
    const box = document.getElementById('composer');
    if (!box) return;
    const style = CBOX_STYLES.indexOf(v) >= 0 ? v : CBOX_DEFAULT;
    CBOX_STYLES.forEach(function (s) { box.classList.toggle('cbox-' + s, s === style); });
    // 「透明」档要给**消息列**加底部 mask（只透背景图、不透被覆盖的文字），
    // 而 #messages 是 #composer-wrap 的**前一个兄弟** ——
    // #composer 上的 class 选不中它。所以同步在 <html> 上打个标记。
    document.documentElement.classList.toggle('cbox-clear-on', style === 'clear');
    const seg = document.getElementById('composer-seg');
    if (seg) {
      seg.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('active', b.dataset.cbox === style);
      });
    }
  }
  (function initComposerBox() {
    const seg = document.getElementById('composer-seg');
    if (!seg) return;
    applyComposerBox(localStorage.getItem('cf_composer_box') || CBOX_DEFAULT);
    seg.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        const v = b.dataset.cbox;
        if (CBOX_STYLES.indexOf(v) < 0) return;
        localStorage.setItem('cf_composer_box', v);
        applyComposerBox(v);
      });
    });
  })();

  // ---------- 外观：对话框宽度/高度滑条（CSS 变量即时生效，localStorage 记忆） ----------
  function applyComposerSize(w, h) {
    document.documentElement.style.setProperty('--composer-max-w', w + 'px');
    document.documentElement.style.setProperty('--composer-min-h', h + 'px');
  }
  (function initComposerSize() {
    const wEl = document.getElementById('opt-comp-w');
    const hEl = document.getElementById('opt-comp-h');
    if (!wEl || !hEl) return;
    const wVal = document.getElementById('opt-comp-w-val');
    const hVal = document.getElementById('opt-comp-h-val');
    // 恢复记忆值（缺省 760 / 60）
    let w = parseInt(localStorage.getItem('cf_composer_w'), 10) || 760;
    let h = parseInt(localStorage.getItem('cf_composer_h'), 10) || 60;
    wEl.value = w; hEl.value = h;
    wVal.textContent = w + 'px'; hVal.textContent = h + 'px';
    applyComposerSize(w, h);
    wEl.addEventListener('input', function () {
      w = +wEl.value;
      wVal.textContent = w + 'px';
      applyComposerSize(w, h);
      localStorage.setItem('cf_composer_w', w);
    });
    hEl.addEventListener('input', function () {
      h = +hEl.value;
      hVal.textContent = h + 'px';
      applyComposerSize(w, h);
      localStorage.setItem('cf_composer_h', h);
    });
  })();

  // ---------- 外观：自定义背景图（最底层 fixed 层，blur/亮度即时生效） ----------
  const bgLayer = (function () {
    const el = document.createElement('div');
    el.id = 'bg-layer';
    document.body.insertBefore(el, document.body.firstChild);
    return el;
  })();
  let bgSaveTimer = null;
  let bgBright = 100;        // 当前亮度（%），供「深浅色自适应」判断
  let bgAvgLum = null;       // 背景图平均亮度 0..1（按图片缓存）
  let bgLumFor = '';         // bgAvgLum 对应的图片 URL

  // ---------- 深浅色自适应：保证文字永远清楚 ----------
  // 需求：亮度调低 → 整页变暗 → 文字必须转白，否则深色文字压在暗背景上完全看不见。
  //
  // 判据不是「滑条值」而是**图片实际有多亮**：一张亮图调到 60% 可能仍然偏亮，
  // 一张暗图即使 100% 也已经够暗。所以先量出图片的平均亮度，再乘上亮度系数。
  const BG_DARK_THRESHOLD = 0.4;   // 有效亮度低于此值 → 切浅色文字

  function syncBgTheme() {
    let dark = workbenchTheme === 'dark';
    if (workbenchTheme === 'system') {
      if (bgLayer.classList.contains('on') && bgAvgLum !== null) {
        dark = bgAvgLum * (bgBright / 100) < BG_DARK_THRESHOLD;
      } else {
        dark = systemTheme.matches;
      }
    }
    document.body.classList.toggle('bg-dark', dark);
    if (!localStorage.getItem('cf_composer_box')) applyComposerBox(dark ? 'black' : CBOX_DEFAULT);
  }

  const workbenchThemes = ['light', 'dark', 'system'];
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  let workbenchTheme = localStorage.getItem('cf_workbench_theme') || 'system';
  if (!workbenchThemes.includes(workbenchTheme)) workbenchTheme = 'system';

  function setWorkbenchTheme(theme) {
    workbenchTheme = theme;
    localStorage.setItem('cf_workbench_theme', theme);
    document.querySelectorAll('#wb-theme-options [data-theme]').forEach(function (btn) {
      const active = btn.dataset.theme === theme;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    syncBgTheme();
  }

  function cycleWorkbenchTheme() {
    setWorkbenchTheme(workbenchThemes[(workbenchThemes.indexOf(workbenchTheme) + 1) % workbenchThemes.length]);
  }

  document.querySelectorAll('#wb-theme-options [data-theme]').forEach(function (btn) {
    btn.addEventListener('click', function () { setWorkbenchTheme(btn.dataset.theme); });
  });
  systemTheme.addEventListener('change', syncBgTheme);
  setWorkbenchTheme(workbenchTheme);

  // 量背景图的平均亮度：缩到 32×32 再读像素，代价可忽略。
  // 图片走同源接口（/api/appearance/background），canvas 不会被跨域污染。
  function loadBgLuminance(url, done) {
    if (bgLumFor === url && bgAvgLum !== null) { done(); return; }
    const img = new Image();
    img.onload = function () {
      try {
        const N = 32;
        const cv = document.createElement('canvas');
        cv.width = N; cv.height = N;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, N, N);
        const d = ctx.getImageData(0, 0, N, N).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) {
          sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        }
        bgAvgLum = sum / (d.length / 4) / 255;
        bgLumFor = url;
      } catch (e) {
        bgAvgLum = null;   // 量不出来就退回浅色主题，不让主题卡在半路
      }
      done();
    };
    img.onerror = function () { bgAvgLum = null; done(); };
    img.src = url;
  }

  function applyBgFilters(blur, bright) {
    bgBright = bright;
    bgLayer.style.filter = 'blur(' + blur + 'px) brightness(' + bright + '%)';
    syncBgTheme();   // 亮度一变就重判深浅色
  }
  function applyBgImage(on) {
    bgLayer.classList.toggle('on', !!on);
    document.body.classList.toggle('has-bg', !!on);
    if (on) {
      const url = '/api/appearance/background?t=' + Date.now();
      bgLayer.style.backgroundImage = 'url(' + url + ')';
      loadBgLuminance(url, syncBgTheme);
    } else {
      bgLayer.style.backgroundImage = '';
      bgAvgLum = null; bgLumFor = '';
      syncBgTheme();
    }
  }
  function saveBg(patch) {
    return fetch('/api/appearance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    }).catch(function () {});
  }
  (function initBackground() {
    const pickBtn = document.getElementById('bg-pick');
    const clearBtn = document.getElementById('bg-clear');
    const blurEl = document.getElementById('opt-bg-blur');
    const brightEl = document.getElementById('opt-bg-bright');
    if (!pickBtn || !blurEl || !brightEl) return;
    const blurVal = document.getElementById('opt-bg-blur-val');
    const brightVal = document.getElementById('opt-bg-bright-val');

    // 回填：模糊/亮度优先 localStorage（即时），再以服务端为准
    let blur = parseInt(localStorage.getItem('cf_bg_blur'), 10); if (isNaN(blur)) blur = 0;
    let bright = parseInt(localStorage.getItem('cf_bg_bright'), 10); if (isNaN(bright)) bright = 100;
    blurEl.value = blur; blurVal.textContent = blur + 'px';
    brightEl.value = bright; brightVal.textContent = bright + '%';
    applyBgFilters(blur, bright);

    fetch('/api/appearance').then(function (r) { return r.json(); }).then(function (d) {
      if (typeof d.blur === 'number' && !localStorage.getItem('cf_bg_blur_touched')) {
        blur = d.blur; blurEl.value = blur; blurVal.textContent = blur + 'px'; applyBgFilters(blur, bright);
      }
      if (typeof d.brightness === 'number' && !localStorage.getItem('cf_bg_bright_touched')) {
        bright = d.brightness; brightEl.value = bright; brightVal.textContent = bright + '%'; applyBgFilters(blur, bright);
      }
      if (d.background_set) applyBgImage(true);
    }).catch(function () {});

    // 模糊与亮度**共用**一个防抖定时器，且每次都提交**完整状态**（blur + brightness）。
    //
    // ⚠️ 早先两个 handler 各自 setTimeout 且只提交自己的字段，后果是：
    // 拖完模糊紧接着拖亮度 → 后者的 clearTimeout 把前者**尚未发出**的保存取消掉，
    // 于是模糊值永远存不进服务端（刷新后被打回原值），而亮度正常。
    // 表现成「设置不生效」，且只在一部分操作顺序下复现，极难自查（2026-09-19 实测抓到）。
    // 合成一次保存后：既不会互相取消，最后一次请求也必然带着全部值。
    function scheduleBgSave() {
      clearTimeout(bgSaveTimer);
      bgSaveTimer = setTimeout(function () { saveBg({ blur: blur, brightness: bright }); }, 400);
    }

    blurEl.addEventListener('input', function () {
      blur = +blurEl.value;
      blurVal.textContent = blur + 'px';
      localStorage.setItem('cf_bg_blur', blur);
      localStorage.setItem('cf_bg_blur_touched', '1');
      applyBgFilters(blur, bright);
      scheduleBgSave();
    });
    brightEl.addEventListener('input', function () {
      bright = +brightEl.value;
      brightVal.textContent = bright + '%';
      localStorage.setItem('cf_bg_bright', bright);
      localStorage.setItem('cf_bg_bright_touched', '1');
      applyBgFilters(blur, bright);
      scheduleBgSave();
    });

    clearBtn.addEventListener('click', function () {
      applyBgImage(false);
      saveBg({ clear: true });
    });

    pickBtn.addEventListener('click', function () {
      pickBtn.disabled = true;
      fetch('/api/appearance/pick', { method: 'POST' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.error) { addError(d.error); return; }
          if (d.builtin) {
            // 内置选择器：Linux 桌面直接走；Termux 上是 termux-storage-get
            // 失败后的**降级路径**（安卓 SAF 选择器要求前台、或存储未授权）。
            // 降级时服务端会带 warning，如实告诉用户为什么换了选图方式，
            // 否则「明明装过 termux-tools 却不能用」就变成了无解释的怪现象。
            if (d.warning) addInfo(d.warning);
            openBuiltinPicker(d.start_path || '', 'file', function (path) {
              if (!path) return;
              saveBg({ background_path: path }).then(function () { applyBgImage(true); });
            }, 'image');
            return;
          }
          if (d.ok && d.path) {
            // 服务端返回 background:true 表示**它已经把路径落库了**，直接生效即可。
            //
            // 否则（老版本服务端、或某个平台分支漏写 cfg）必须自己补一次显式保存：
            // 背景图由 /api/appearance/background 提供，那个接口读的是服务端配置里的路径，
            // 没落库就永远 404 —— 图层 .on 了却无图可画，界面上一点反应都没有。
            // 这正是 Windows 分支曾经的 bug（2026-09-19），前端这层兜底可以防复发。
            // ⚠️ 必须等保存完成再 applyBgImage，否则请求会赶在落库前发出、照样 404。
            if (d.background) { applyBgImage(true); return; }
            saveBg({ background_path: d.path }).then(function () { applyBgImage(true); });
            return;
          }
        })
        .catch(function (e) { addError('选择背景图失败：' + e); })
        .then(function () { pickBtn.disabled = false; });
    });
  })();

  // ---------- 记忆管理页（当前工作区） ----------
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
    fetch('/api/memory').then(function (r) { return r.json(); })
      .then(function (d) { renderMemories(d.items || []); });
  }
  document.getElementById('mem-add').addEventListener('click', function () {
    const inputEl = document.getElementById('mem-new');
    const v = inputEl.value.trim();
    if (!v) return;
    fetch('/api/memory', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: v })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok) { inputEl.value = ''; renderMemories(d.items); }
    });
  });
  document.getElementById('mem-new').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') document.getElementById('mem-add').click();
  });
  // 进入记忆页时刷新
  settingsOverlay.querySelectorAll('.nav-item[data-page="memory"]').forEach(function (n) {
    n.addEventListener('click', loadMemories);
  });

  // ---------- 技能管理页 v2（分层展示 / 启停 / 导入导出 .zip / 删除） ----------
  const skillScopeLabels = { workspace: '工作区', global: '全局', compat: '兼容', builtin: '内置' };
  function renderSkills(items) {
    render(items?.length ? items.map(skill => {
      const scope = skill.scope || 'workspace';
      const name = skill.name;
      return h(CFGSettings.Skill, { key: scope + '/' + name, skill, scopeLabel: skillScopeLabels[scope] || scope,
        edit: () => openSkillEditor(skill),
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
    render(h(preact.Fragment, null,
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
      renderSkills((r.data && r.data.items) || []);
    });
  }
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
  settingsOverlay.querySelectorAll('.nav-item[data-page="skills"]').forEach(function (n) {
    n.addEventListener('click', loadSkillsPage);
  });

  // ---------- 常规页：模型用量统计（/api/cost）与系统运行自检（/api/doctor） ----------
  function buildCostTable(title, bucket) {
    if (!bucket?.models?.length) return null;
    function row(m, name) {
      const cells = [name, Number(m.requests || 0), fmtTokens(m.input_tokens), fmtTokens(m.cached_tokens),
        fmtTokens(m.output_tokens), Number(m.cache_hit_percent || 0).toFixed(1) + '%'];
      return h('tr', { key: name }, cells.map(value => h('td', null, value)));
    }
    return h(preact.Fragment, null,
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

  const costRefreshBtn = document.getElementById('cost-refresh');
  if (costRefreshBtn) costRefreshBtn.addEventListener('click', loadCostPanel);
  const doctorRunBtn = document.getElementById('doctor-run');
  if (doctorRunBtn) doctorRunBtn.addEventListener('click', runDoctorCheck);
  settingsOverlay.querySelectorAll('.nav-item[data-page="general"]').forEach(function (n) {
    n.addEventListener('click', loadCostPanel);
  });
  // 进入设置 MCP 页时刷新列表
  settingsOverlay.querySelectorAll('.nav-item[data-page="mcp"]').forEach(function (n) {
    n.addEventListener('click', renderMcpSettings);
  });

  // ---------- 内置插件页：列表 + 滑块开关 ----------
  // 只列一个列表：名称 / 用途 / 调用时机 + 滑块；拨动立即生效（注册/注销工具
  // + 同步提示词注入）并持久化到 local.yaml。
  async function renderBuiltinPlugins() {
    const box = $('#builtin-items');
    const empty = text => h('div', { class: 'mi-empty' }, text);
    render(empty('加载中…'), box);
    const [res] = await Promise.all([api('/api/builtin-plugins'), modelChoices.length || fetchModelChoices()]);
    const items = res.data?.items || [];
    render(!res.ok ? empty('插件列表加载失败，请确认服务正在运行') :
      items.length ? items.map(plugin => h(CFGSettings.Builtin, {
        key: plugin.id, plugin, choices: modelChoices || [],
        async save(patch) {
          const r = await api('/api/builtin-plugins', { method: 'PATCH', body: { id: plugin.id, ...patch } });
          if (r.ok && r.data.ok) return true;
          showBanner('保存插件设置失败：' + (r.data.error || '未知原因'), 'error');
          return false;
        }
      })) : empty('没有可用的内置插件'), box);
  }
  settingsOverlay.querySelectorAll('.nav-item[data-page="builtin"]').forEach(function (n) {
    n.addEventListener('click', renderBuiltinPlugins);
  });

  // ---------- 子智能体页：总开关 / 并发上限 / 能力限制 ----------
  // 后端 /api/subagents 按指针语义做「部分更新」：这里永远只提交被改动的那一项，
  // 避免用界面上的旧值覆盖用户刚在别处（如插件页）改过的开关。
  // 总开关与「插件」页的内置插件开关是同一字段，两边切换都会立即互相体现。
  function setSubagentNote(msg, ok) {
    const el = document.getElementById('subagents-result');
    if (!el) return;
    el.className = 'settings-note' + (ok === true ? ' ok' : ok === false ? ' fail' : '');
    el.textContent = msg || '';
  }

  // syncSubagentLocks 让界面反映真实的生效关系：
  // 总开关关闭 → 其余项都无意义，置灰；总开关开启但禁写 → 删除开关无意义，置灰。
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

  // stepsLabel 把「0 = 跟随主循环」讲清楚。0 不是一个可以自己解释的数字，
  // 光显示「0 步」会让人以为子智能体一步都不跑。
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
    // 步数上限：0 = 跟随主循环。滑条式的数字框留 min=0，让人能调回「跟随」。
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
    fetch('/api/subagents').then(function (r) { return r.json(); }).then(function (d) {
      applySubagentView(d);
      setSubagentNote('');
    }).catch(function () {
      setSubagentNote('子智能体设置加载失败，请确认服务正在运行', false);
    });
  }

  // postSubagentSetting 提交一项改动；成功后用服务端回传的设置整体重绘（含越界收敛后的值）。
  function postSubagentSetting(patch, okMsg) {
    setSubagentNote('保存中…');
    return fetch('/api/subagents', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (res) {
      if (!res.ok) {
        setSubagentNote('保存失败：' + (res.d.error || '未知错误'), false);
        return false;
      }
      if (res.d.settings) applySubagentView(res.d.settings);
      setSubagentNote(okMsg || '已保存', true);
      return true;
    }).catch(function () {
      setSubagentNote('保存失败（服务不可达）', false);
      return false;
    });
  }

  (function bindSubagentSettings() {
    const on = document.getElementById('sub-enabled');
    if (!on) return;

    on.addEventListener('change', function () {
      const want = on.checked;
      on.disabled = true;
      postSubagentSetting({ enabled: want }, want ? '已启用多智能体协作' : '已关闭多智能体协作')
        .then(function (ok) { if (!ok) on.checked = !want; syncSubagentLocks(); });
    });

    const range = document.getElementById('sub-max');
    const val = document.getElementById('sub-max-val');
    range.addEventListener('input', function () { val.textContent = range.value + ' 个'; });
    range.addEventListener('change', function () {
      postSubagentSetting({ max_concurrent: Number(range.value) }, '并发上限已设为 ' + range.value + ' 个')
        .then(function (ok) { if (!ok) loadSubagentSettings(); });
    });

    // 单任务步数上限：0 = 跟随主循环。数字框在 input 时先本地回显（打字手感），
    // change 时才提交；失败一律重拉服务端视图，避免界面留着没存上的值。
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
      const n = isFinite(raw) && raw > 0 ? Math.floor(raw) : 0; // 空/非法/负数 → 0（跟随）
      steps.value = n;
      const msg = n ? '单任务步数上限已设为 ' + n + ' 步' : '已改为跟随主循环的步数上限';
      postSubagentSetting({ max_steps: n }, msg)
        .then(function (ok) { if (!ok) loadSubagentSettings(); });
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
  })();
  settingsOverlay.querySelectorAll('.nav-item[data-page="subagents"]').forEach(function (n) {
    n.addEventListener('click', loadSubagentSettings);
  });

  // ---------- 归档管理页：查看 / 恢复 / 永久删除 ----------
  function fmtArchDays(at) {
    if (!at) return '';
    const days = Math.floor((Date.now() / 1000 - at) / 86400);
    return days <= 0 ? '今天归档' : '已归档 ' + days + ' 天（满 10 天自动删除）';
  }
  // 单条已归档会话的行（三点：恢复到侧栏 / 永久删除）
  function archSessionRow(s) {
    function menu(dots) {
      showInlineMenu(dots, [
        { label: '恢复到侧栏', fn: function () {
          fetch('/api/sessions', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: s.id, archived: false })
          }).then(function () { loadArchived(); loadSessionList(); });
        } },
        // ⚠️ 必须带 confirmDelete：这是**永久**删除，删掉就没了。
        // 侧栏 ⋯ 的同名操作（renderSessions）一直有二次确认，归档页这条漏了 ——
        // 同一个不可逆操作，两处保护等级不一致，归档页一点就没（2026-09 审计发现）。
        { label: '永久删除', danger: true, confirmDelete: true, fn: function () {
          fetch('/api/sessions?id=' + encodeURIComponent(s.id), { method: 'DELETE' })
            .then(function () { loadArchived(); loadSessionList(); });
        } },
      ]);
    }
    return h('div', { class: 'arch-item', key: s.id },
      h('div', { class: 'arch-main' }, h('div', { class: 'arch-title' }, s.title || '未命名会话'),
        h('div', { class: 'arch-meta' }, (s.message_count || 0) + ' 条消息')),
      h('span', { class: 'arch-days' }, fmtArchDays(s.archived_at)),
      h(SidebarButton, { title: '操作', dots: true, onClick: menu }));
  }
  // 恢复整个项目：把该项目下全部已归档会话一次性恢复。
  // 与侧栏 ⋯ 的「归档」（一次点掉整组）对称 —— 否则归档是一步、恢复是 N 步。
  function restoreWorkspace(ws, n) {
    fetch('/api/workspaces', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: ws, archive: false })
    }).then(function (r) {
      if (!r.ok) { addError('恢复项目失败，请重试'); return; }
      addInfo('已把 ' + (n ? n + ' 条' : '') + '会话恢复到侧栏');
      loadArchived();
      loadSessionList();
    }).catch(function () { addError('恢复项目失败（服务不可达）'); });
  }
  // 归档页：按项目分组渲染，组头带「恢复整个项目」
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
    fetch('/api/sessions?archived=1').then(function (r) { return r.json(); })
      .then(function (d) { renderArchived(d.items || []); });
  }
  settingsOverlay.querySelectorAll('.nav-item[data-page="archived"]').forEach(function (n) {
    n.addEventListener('click', loadArchived);
  });
  // ---------- 模型管理：供应商 ▸ 模型 ▸ 详情 三栏 ----------
  //
  // 自供应商机制引入后，连接信息（Base URL / 协议 / 密钥）只在「供应商」上维护
  // 一份，模型条目只留 id 与显示名。旧版三个子 Tab（模型列表 / 供应商管理 /
  // 添加模型）各自成页、同一份数据三处重复渲染，已整体重排为单页三栏：
  //   · 栏 1 供应商（含「全部模型」与「未归属供应商」伪分组）
  //   · 栏 2 所选分组的模型列表（行只留「设为当前」，编辑在右栏；支持多选批量）
  //   · 栏 3 选中对象详情：模型表单 / 供应商连接信息 / 新增表单
  // 窄屏（app.css 的 820px 断点）三栏收成单栏下钻，用 #m3 上的 show-* 类切换。

  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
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

  // Dedicated host for controls with an independent lifecycle (keys, preset buttons, context).
  function controlHost(node) {
    return h('span', { style: { display: 'contents' }, ref: host => { if (host) host.appendChild(node); } });
  }

  function protocolSelect(ref, current) {
    return h('select', { ref, value: current === 'anthropic' ? 'anthropic' : 'openai' },
      h('option', { value: 'openai' }, 'OpenAI'), h('option', { value: 'anthropic' }, 'Anthropic'));
  }

  function modelLimits(ctxIn, ctxOut, vision, video, rpm, ref) {
    return h(preact.Fragment, null,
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
  // 统一 API：JSON 解包。网络异常返回 {ok:false,...} 而不是 reject ——
  // 调用点全是「拿 d.error 显示到 note」，reject 会让每个调用点多一段 catch。
  function api(url, opts) {
    opts = opts || {};
    if (opts.body && typeof opts.body !== 'string' && !(typeof FormData !== 'undefined' && opts.body instanceof FormData)) {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    function unpack(r) {
      return r.text().then(function (t) {
        var data = {};
        try { data = t ? JSON.parse(t) : {}; } catch (e) { data = { error: t.slice(0, 300) }; }
        return { ok: r.ok, status: r.status, data: data };
      });
    }
    return fetch(url, opts).then(function (r) {
      // 服务重启会换令牌：第一次请求可能带着旧 Cookie 拿到 401，
      // 而服务端已在 401 响应里把新 Cookie 带回来了 —— 重试一次即可自愈，
      // 不必让用户手动刷新页面。
      if (r.status === 401) return fetch(url, opts).then(unpack);
      return unpack(r);
    }).catch(function (e) {
      return { ok: false, status: 0, data: { error: '服务不可达：' + e } };
    });
  }

  var ALL = '__all__';       // 「全部模型」伪分组
  var modelsCache = [];      // 最近一次 /api/models/list 的脱敏模型列表
  var providersCache = [];   // 同上，供应商列表
  var activeModelId = '';    // 当前生效模型 id
  var provSel = ALL;         // 当前选中的分组：ALL | ''（未归属）| provider id
  var provNameFilter = '';
  var modelNameFilter = '';
  var modelSel = '';         // 详情栏当前打开的模型 id
  var detailMode = '';       // '' | 'model' | 'newmodel' | 'provider'

  var CTX_PRESETS_IN = [1048576, 524288, 262144, 131072]; // 1M / 512K / 256K / 128K
  var CTX_PRESETS_OUT = [393216, 262144, 131072];         // 384K / 256K / 128K

  function loadLibrary() {
    return api('/api/models/list').then(function (res) {
      var d = res.data || {};
      modelsCache = d.models || [];
      providersCache = d.providers || [];
      activeModelId = d.active || '';
      return d;
    });
  }
  function findProvider(id) {
    for (var i = 0; i < providersCache.length; i++) {
      if (providersCache[i].id === id) return providersCache[i];
    }
    return null;
  }
  function modelsOfProvider(pid) {
    return modelsCache.filter(function (m) { return (m.provider_id || '') === pid; });
  }
  function providerKeyLabel(p) {
    if (!p) return '未设置';
    if (p.key_source === 'env') return p.key_name ? ('环境变量 ' + p.key_name) : '未设置环境变量';
    if (p.key_plain) return p.key_plain;
    return p.key_set ? '已保存（留空保持不变）' : '未设置';
  }
  function m3Show(pane) { // 'prov' | 'models' | 'detail' —— 仅窄屏生效
    var m3 = $('#m3');
    if (!m3) return;
    m3.classList.toggle('show-prov', pane === 'prov');
    m3.classList.toggle('show-models', pane === 'models');
    m3.classList.toggle('show-detail', pane === 'detail');
  }

  /* ---------- 上下文档位选择器 ---------- */
  function buildCtxPicker(current, presets, fallback) {
    const node = el('span', 'ctx-pick');
    let value = String(Number(current) || fallback);
    function update(next) {
      value = next;
      render(h(preact.Fragment, null,
        h('input', { type: 'number', class: 'ctx-num', value, onInput: e => update(e.currentTarget.value) }),
        h('span', { class: 'ctx-chips' }, presets.map(v => h('button', {
          key: v, type: 'button', class: 'ctx-chip' + (Number(value) === v ? ' on' : ''),
          'data-v': v, title: fmtCtxSlot(v) + ' = ' + v + ' tokens', onClick: () => update(String(v))
        }, fmtCtxSlot(v))))), node);
    }
    update(value);
    return { node, value: () => Number(value) || fallback, set: v => update(String(Number(v) || fallback)) };
  }

  /* ---------- 多模态三态分段 ---------- */
  function buildCapSeg(which, value, batch = false) {
    const node = el('div', 'key-seg cap');
    const choices = [['unset', '不声明', null], ['yes', '支持', true], ['no', '不支持', false]];
    if (batch) choices.unshift(['keep', '不修改', undefined]);
    let state = batch ? undefined : value ?? null;
    function select(next) {
      state = next;
      render(choices.map(([id, text, option]) => h('button', {
        key: id, type: 'button', 'data-cap': id, 'aria-pressed': String(state === option),
        class: state === option ? 'active' : '', onClick: () => select(option)
      }, text)), node);
    }
    select(state);
    return { node, get: () => state };
  }

  /* ---------- 密钥控件（供应商表单 / 未归属条目） ---------- */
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

  /* ---------- 栏 1：供应商列表 ---------- */
  function ProviderRow({ id, label, count, sub, disabled, manageable }) {
    const active = provSel === id;
    function choose() {
      provSel = id;
      modelSel = '';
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
    const q = provNameFilter.trim().toLowerCase();
    const rows = [];
    function provItem(id, label, count, opts = {}) {
      if (q && !label.toLowerCase().includes(q) && !(opts.sub || '').toLowerCase().includes(q)) return;
      rows.push(h(ProviderRow, { key: id, id, label, count, ...opts }));
    }
    provItem(ALL, '全部模型', modelsCache.length);
    const unattached = modelsOfProvider('');
    if (unattached.length) provItem('', '未归属供应商', unattached.length, { sub: '各条目自带连接信息', disabled: true });
    for (const p of providersCache) {
      provItem(p.id, p.name || p.id, modelsOfProvider(p.id).length, {
        disabled: p.disabled, sub: p.base_url, manageable: true
      });
    }
    render(rows.length ? rows : h('div', { class: 'list-empty' }, q ? '没有匹配的供应商' : '还没有供应商'), box);
  }

  /* ---------- 栏 2：模型列表 ---------- */
  function currentGroupModels() {
    if (provSel === ALL) return modelsCache.slice();
    return modelsCache.filter(function (m) { return (m.provider_id || '') === provSel; });
  }

  function renderModelList() {
    var box = $('#m-model-list');
    if (!box) return;


    // 头部：当前分组标题 + 计数
    var title = '全部模型', sub = '';
    if (provSel === ALL) {
      var provCount = providersCache.length;
      sub = modelsCache.length + ' 个模型 · 来自 ' + provCount + ' 个供应商与 ' +
        modelsOfProvider('').length + ' 条未归属条目';
    } else if (provSel === '') {
      title = '未归属供应商';
      sub = '连接信息写在各条目上';
    } else {
      var p = findProvider(provSel);
      title = p ? (p.name || p.id) : '供应商';
      if (p) sub = p.base_url + (p.disabled ? ' · 已停用' : '');
    }
    $('#m-main-title').textContent = title;
    $('#m-main-sub').textContent = sub;
    var discBtn = $('#m-disc');
    discBtn.disabled = !(provSel && provSel !== ALL && findProvider(provSel));
    discBtn.title = discBtn.disabled ? '先选中一个供应商，再获取其上游模型列表' : '向该供应商上游请求模型列表';

    var list = currentGroupModels();
    var q = modelNameFilter.trim().toLowerCase();
    if (q) {
      list = list.filter(function (m) {
        return (m.id || '').toLowerCase().indexOf(q) >= 0 ||
          (m.name || '').toLowerCase().indexOf(q) >= 0;
      });
    }
    // 当前生效模型排最前
    list.sort(function (a, b) {
      var aa = a.id === activeModelId ? 0 : 1;
      var bb = b.id === activeModelId ? 0 : 1;
      return aa - bb;
    });

    lastListIds = list.map(function (m) { return m.id; });

    render(list.length ? list.map(m => h(ModelRow, { key: m.id, model: m })) :
      h('div', { class: 'list-empty' }, q ? '没有匹配的模型' :
        (modelsCache.length ? '该分组下没有模型' : '还没有模型：点右上角「＋ 添加模型」新建')), box);
    batchSyncBar();
  }

  function ModelRow({ model: m }) {
    const current = m.id === activeModelId;
    const checked = batchMode && !!batchSel[m.id];
    function select() {
      if (!batchMode) return openModelDetail(m.id);
      if (checked) delete batchSel[m.id]; else batchSel[m.id] = true;
      renderModelList();
    }
    const badge = (cls, text) => h('span', { class: cls }, text);
    const provider = m.provider_id && findProvider(m.provider_id);
    let meta = m.id + ' · 上下文 ' + fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out);
    if (m.rpm > 0) meta += ' · 限 ' + m.rpm + ' RPM';
    if (provSel === ALL) meta += ' · ' + (provider ? provider.name || m.provider_id : '未归属');
    return h('div', { class: 'mrow' + (batchMode ? ' batch' : m.id === modelSel ? ' active' : '') +
      (checked ? ' sel' : ''), onClick: select },
      batchMode && h('input', { type: 'checkbox', class: 'row-check', checked,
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

  /* ---------- 批量管理（中间栏） ---------- */
  var batchMode = false;
  var batchSel = {};
  var batchPanelKind = '';
  var lastListIds = [];

  function batchSelectedIds() {
    return Object.keys(batchSel).filter(function (id) {
      return modelsCache.some(function (m) { return m.id === id; });
    });
  }
  function batchSyncBar() {
    if (batchPanelKind === 'del') renderBatchDelete($('#m-batch-panel'));
    var ids = batchSelectedIds();
    var cnt = $('#m-batch-count');
    if (cnt) cnt.textContent = '已选 ' + ids.length + ' 项';
    var all = $('#m-batch-all');
    if (all) all.checked = lastListIds.length > 0 && lastListIds.every(function (id) { return !!batchSel[id]; });
  }
  function setBatchMode(on) {
    batchMode = on;
    batchSel = {};
    batchPanelKind = '';
    var btn = $('#m-batch');
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? '退出批量' : '批量管理';
    $('#m-batch-bar').classList.toggle('hidden', !on);
    $('#m-batch-panel').classList.add('hidden');
    render(null, $('#m-batch-panel'));
    renderModelList();
    batchSyncBar();
  }

  /* 批量 patch → 单条保存载荷。未指明的字段沿用条目现值：
     vision/video 只有 true/false 才下发（null/未改 = 不声明），
     与编辑表单的省略语义一致。 */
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
        var m = modelsCache.filter(function (x) { return x.id === id; })[0];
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
      ids.forEach(function (id) { delete batchSel[id]; });
      if (ids.indexOf(modelSel) >= 0) { detailMode = ''; renderDetailEmpty(); }
      refreshModelViews();
    });
  }

  /* 四态能力分段（批量用：默认「不修改」） */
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
    batchPanelKind = batchPanelKind === kind ? '' : kind;
    panel.classList.toggle('hidden', !batchPanelKind);
    render(null, panel);
    if (!batchPanelKind) return;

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
      (ids.includes(activeModelId) ? '其中包含当前生效模型：只从列表移除，当前对话不受影响。' : '');
    render(h(preact.Fragment, null, h('div', { class: 'bp-row' }, tip),
      h('div', { class: 'bp-actions' },
        h('button', { type: 'button', class: 'btn danger-ghost small', disabled: !ids.length,
          onClick: e => { e.currentTarget.disabled = true; batchDelete(note); } }, '确认删除 ' + ids.length + ' 个'),
        h('span', { class: 'note', ref: e => { note = e; } }))), panel);
  }

  /* ---------- 视图刷新：模型库变更后的**唯一出口** ---------- */
  //
  // 一次取数 → 重绘三栏 → 同步主界面。缺一不可：
  //   · modelsLoaded 置假让 loadModels() 重拉生效配置与对话框弹层快照 ——
  //     删掉的可能就是当前模型，或改的是当前供应商的地址/密钥；
  //   · 三栏渲染成本就是几十个节点，无条件全刷，调用点不必知道自己站在哪栏。
  function refreshModelViews() {
    modelsLoaded = false;
    return loadLibrary().then(function () {
      // 选中的分组可能已不存在（供应商被删）→ 回到「全部」
      if (provSel !== ALL && provSel !== '' && !findProvider(provSel)) provSel = ALL;
      renderProvSide();
      renderModelList();
      ensureDetailStillValid();
      return loadModels();
    });
  }
  function ensureDetailStillValid() {
    if (detailMode === 'model' && modelSel) {
      var hit = modelsCache.filter(function (m) { return m.id === modelSel; })[0];
      if (!hit) { renderDetailEmpty(); return; }
      if ($('#m-detail .d-form')) return; // 正在编辑时不重绘，避免打断输入
      openModelDetail(modelSel);
    }
  }
  // 进入页面 / 对话框弹层切了模型之后：先取数再重绘。
  // 与 refreshModelViews 的区别是**不动** modelsLoaded —— 打开设置页不该
  // 连带把主界面的生效配置也重拉一遍。
  function loadModelViews() {
    return loadLibrary().then(function () {
      renderProvSide();
      renderModelList();
      if (detailMode) {
        // 刷新时留在原来的详情上；正在编辑的表单不重绘，避免打断输入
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

  /* ---------- 栏 3：模型详情 / 编辑器 ---------- */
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
    detailMode = '';
    modelSel = '';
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
    var m = modelsCache.filter(function (x) { return x.id === id; })[0];
    if (!m) return;
    detailMode = 'model';
    modelSel = id;
    renderModelList(); // 选中高亮由 renderModelList 负责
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
    render(h(preact.Fragment, null,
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
      // 挂供应商时也带上密钥三件套：测试用「所见即所得」的当前值，
      // 改过但还没保存的密钥可以直接先测（applyProviderDefaults 在给了密钥时不覆盖）。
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
          detailMode = '';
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
      // 供应商共享密钥被改过 → 先落供应商（带 key_touched 明确提交），
      // 再存模型本身（模型仍走 inherit_key，不在条目上留覆盖）。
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

  /* 从详情表单收集模型字段（编辑与新增共用）。
     沿用原设置页的语义：
     - 归属供应商 → 连接三件套不提交，inherit_key 清掉条目上的历史遗留密钥
       （此时密钥改的是供应商本身，由调用方先走 /api/providers/save）；
     - 未归属旧条目 → 原样带回 base_url / protocol / key_source / key_name；
       密钥框动过才提交 key_value，没动则服务端按「保持已存」处理。 */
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

  /* ---------- 新增模型 ---------- */
  function openNewModel(presetProviderId) {
    detailMode = 'newmodel';
    modelSel = '';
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
    render(h(preact.Fragment, null,
      field('归属供应商', h('select', { ref: e => { provSelEl = e; },
        value: presetProviderId && findProvider(presetProviderId) ? presetProviderId : '' },
        h('option', { value: '' }, '＋ 新建供应商（在本表单填地址与密钥）'),
        providersCache.map(p => h('option', { key: p.id, value: p.id }, (p.name || p.id) + (p.disabled ? '（已停用）' : ''))))),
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

    // 上游模型勾选面板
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
        detailMode = '';
        renderDetailEmpty();
        refreshModelViews();
        m3Show('models');
      });
    });
    acts.appendChild(saveBtn);
    box.appendChild(acts);
  }

  /* ---------- 供应商详情 / 编辑器 ---------- */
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
    detailMode = 'provider';
    modelSel = '';
    renderModelList();
    m3Show('detail');

    var box = $('#m-detail');
    box.innerHTML = '';
    detailHead(box, isNew ? '新建供应商' : (p.name || p.id),
      isNew ? '选择预设可自动填写连接信息，也可自定义。切换预设会清空明文密钥。' : (p.base_url + (p.disabled ? ' · 已停用' : '')));

    const form = el('div', 'd-form');
    const keyCtl = buildKeyControl(p);
    let nameIn, urlIn, protoSel, preset;
    render(h(preact.Fragment, null,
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
      // 「获取上游模型列表」按钮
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
            provSel = ALL;
            detailMode = '';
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
        provSel = body.id;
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

  /* ---------- 模型页事件绑定 ---------- */
  $('#m-prov-new').addEventListener('click', function () { openProviderDetail(null); });
  $('#m-add').addEventListener('click', function () {
    var preset = (provSel && provSel !== ALL) ? provSel : '';
    openNewModel(preset);
  });
  $('#m-batch').addEventListener('click', function () { setBatchMode(!batchMode); });
  $('#m-batch-all').addEventListener('change', function () {
    var on = this.checked;
    lastListIds.forEach(function (id) { if (on) batchSel[id] = true; else delete batchSel[id]; });
    renderModelList();
    batchSyncBar();
  });
  $('#m-batch-ctx').addEventListener('click', function () { toggleBatchPanel('ctx'); });
  $('#m-batch-rpm').addEventListener('click', function () { toggleBatchPanel('rpm'); });
  $('#m-batch-cap').addEventListener('click', function () { toggleBatchPanel('cap'); });
  $('#m-batch-del').addEventListener('click', function () { toggleBatchPanel('del'); });
  $('#m-back-prov').addEventListener('click', function () { m3Show('prov'); });
  $('#m-prov-filter').addEventListener('input', function () { provNameFilter = this.value; renderProvSide(); });
  $('#m-model-filter').addEventListener('input', function () { modelNameFilter = this.value; renderModelList(); });
  $('#m-disc').addEventListener('click', function () {
    if (provSel && provSel !== ALL && findProvider(provSel)) openProviderDetail(provSel);
  });
  $('#nav-models').addEventListener('click', function () {
    CFGApp.navigate('models');
    loadModelViews();
  });

  /* ══════════════════════════════════════════════════════════════════
     竖屏 / 窄屏适配
     ══════════════════════════════════════════════════════════════════

     界面按**横屏**布局设计：触屏竖屏只显示「请横屏使用」提示（index.html 的
     #rotate-hint + app.css 的 @media (orientation: portrait) and (pointer: coarse)），原先那套移动端
     抽屉 / 顶部浮条（#m-topbar、#m-scrim、body.m-drawer-open）已整体删除。

     这里只剩两件 CSS 做不到的事：
       1. 竖屏下的可视高度测量（--app-h）
       2. 断点切换时清掉上一侧留下的内联状态

     为什么整块追加在文件末尾、而不是改上面的既有函数：
       web/test/render_md.test.js 里有针对 ui.js **源码文本**的断言，其中
       至少一条是**顺序断言**（indexOf(head.appendChild(add)) 必须早于
       indexOf(head.appendChild(dots))）。移动既有代码的位置就可能把它弄红，
       而项目纪律是「纯重构：任何一个原有测试变红立即回滚」。追加在末尾
       改动面最小 —— 上面一行都不动。

     断点条件必须与 app.css **逐字一致**，否则会出现「CSS 已切竖屏但 JS
     仍按横屏处理」的错位。改一处记得改另一处。 */
  (function mobileShell() {
    // 与 app.css 的 @media (orientation: portrait) and (pointer: coarse) 对齐
    const MQ = '(orientation: portrait) and (pointer: coarse)';
    const mq = window.matchMedia ? window.matchMedia(MQ) : null;

    function isPortrait() { return mq ? mq.matches : false; }

    /* ── 容器高度：写 --app-h ───────────────────────────────────
       CSS 单位在这里都不可靠（详见 app.css 那段注释）：
         100vh  = 地址栏收起时的视口高 → 聊天时容器高过可见区，
                  #composer-wrap 贴的那个底边看不见，输入框被切在屏幕外；
         100dvh = Chrome Android 上会朝收起态取值，首屏常常直接给大的那个，
                  实测与 100vh 同症状。
       visualViewport.height 才是「当前真正看得见的那块高度」——
       已扣掉地址栏，也会在软键盘弹出时缩小，于是 composer 会自己升上去。

       仍然取 innerHeight 的较小值兜底：visualViewport 是较新的 API，
       缺失时 innerHeight 至少是「跟着地址栏变」的那个，比 100vh 强。 */
    const vv = window.visualViewport;
    function measureH() {
      return Math.round(visibleViewportHeight());
    }
    function syncViewport() {
      if (!isPortrait()) return;
      document.documentElement.style.setProperty('--app-h', measureH() + 'px');
    }

    /* 旋转与键盘动画都不是「一次到位」：
       orientationchange 在旋转**开始**时就触发，那刻读 innerHeight
       拿到的还是旋转前的值；而真正的 resize 有些浏览器补发、有些干脆不发。
       只挂事件就会卡在旧高度上 —— 正是最初报的「没有适配实际高度」。
       所以额外连续量到稳定为止：连续 3 帧同值即认定稳定并停手，
       最多量 30 帧（约 0.5 秒）。代价是旋转瞬间几十次 rect 读取，可忽略。

       注意横屏↔竖屏**不跨断点**（844×390 命中 max-height:520px，
       390×844 命中 max-width:820px，两边都是移动端），所以
       resetForBreakpoint 那条路不会触发，状态不会在这里被继承，
       只会在这里被重新量出来。 */
    function syncViewportStable() {
      syncViewport();
      let last = measureH(), same = 0, tries = 0;
      (function tick() {
        const h = measureH();
        if (h !== last) {
          last = h; same = 0;
          document.documentElement.style.setProperty('--app-h', h + 'px');
        } else if (++same >= 3) return;
        if (++tries < 30) requestAnimationFrame(tick);
      })();
    }
    if (vv) {
      vv.addEventListener('resize', syncViewportStable);
      vv.addEventListener('scroll', syncViewport);
    }
    window.addEventListener('resize', syncViewportStable);
    window.addEventListener('orientationchange', syncViewportStable);
    if (screen.orientation) screen.orientation.addEventListener('change', syncViewportStable);

    /* 模型管理页的窄屏下钻（供应商 → 模型 → 详情）由 #m3 上的 show-* 类
       驱动（m3Show），显示哪一栏纯由 CSS 决定；这里只在断点切换时把
       上一侧的状态清干净，避免转屏后落在半截下钻里。 */

    /* 断点切换：把上一侧残留的状态清干净。
       漏清的后果是具体的，不是「可能有点怪」：
         · 桌面拖拽过侧栏 → inline width 会被搬进手机抽屉，抽屉宽度失控
         · 手机上开着抽屉 → 转桌面后侧栏被 transform 藏在屏外，看起来像侧栏坏了
         · 设置页开着 → 转桌面后设置还占着全屏 */
    function resetForBreakpoint(portrait) {
      if (portrait) {
        syncViewport();
      } else {
        m3Show('prov');
        const sidebar = document.getElementById('sidebar');
        if (sidebar) { sidebar.style.width = ''; sidebar.style.transform = ''; }
        document.querySelectorAll('.popup:not(.hidden)').forEach(function (p) {
          p.classList.add('hidden');
        });
        // 横屏不读 --app-h，留着就是个没人用的内联值；清掉避免调试时误导
        document.documentElement.style.removeProperty('--app-h');
      }
    }
    if (mq) {
      if (mq.addEventListener) mq.addEventListener('change', function (e) { resetForBreakpoint(e.matches); });
      else if (mq.addListener) mq.addListener(function (e) { resetForBreakpoint(e.matches); });
    }

    syncViewport();
  })();

  let workbenchFrame = 0;
  function queueWorkbenchView() {
    if (!workbench || workbenchFrame) return;
    workbenchFrame = requestAnimationFrame(function () {
      workbenchFrame = 0;
      const active = sessionsCache.find(s => s.id === sessionID);
      const root = (active && active.workspace) || workspaceRoot;
      const empty = messagesEl.childElementCount === 0;
      workbench.updateView({
        id: sessionID, root, activeRoot: workspaceRoot, sessions: sessionsCache.filter(s => !blankSession(s)), empty,
        title: empty ? '' : (active && active.title) || '当前任务',
        workspaceName: root ? wsDisplayName(root, active?.workspace_name || wsNameOf(root)) : '',
        ready: wsReady, busy: anyRunning(),
        changing: sessionChanging || workspaceChanging || sending,
        status: viewRunning() ? 'running' : sending ? 'sending' : taskStatuses.get(sessionID)
      });
    });
  }

  async function rewindFromWorkbench(id, step) {
    const session = sessionsCache.find(s => s.id === id);
    if (anyRunning() || id !== sessionID || !session?.workspace || session.workspace !== workspaceRoot) {
      showBanner('请在该任务所属项目中、且所有任务空闲时回滚。', 'warn');
      return false;
    }
    const response = await api('/api/sessions/rewind', { method: 'POST', body: { id, to_step: step } });
    if (!response.ok || !response.data.ok) {
      showBanner(response.data.error || '回滚未完成。', 'error');
      return false;
    }
    const result = response.data.result;
    if (sessionID === id) {
      addInfo(describeRewind(result));
      wsSend({ type: 'checkpoints', session_id: id });
    }
    return !!result && !result.failed;
  }

  workbench = CodeForgeWorkbench.mount({
    api, fmtTokens, ctxCompressBox, loadSession, toolPhrase, goApproval,
    rewind: rewindFromWorkbench,
    requestContext: function () { wsSend({ type: 'context', session_id: sessionID }); },
    globalSearch: openGlobalSearch,
    newTask: function () {
      doNewSession();
      input.focus();
    },
    chooseWorkspace: function () { $('#new-chat-btn').click(); },
    selectModel: function () {
      if (modelPop.classList.contains('hidden')) modelBtn.click();
      modelBtn.focus();
    },
    browseFiles: function () { $('#more-browse-workspace').click(); },
    settings: function () { openSettingsBtn.click(); },
    theme: cycleWorkbenchTheme,
    fillPrompt: function (prompt) {
      setInputValue(prompt);
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.defaultPrevented || e.isComposing || e.altKey) return;
    if (e.key && e.key.toLowerCase() === 'k') {
      if (searchOverlay && !searchOverlay.classList.contains('hidden') && !searchOverlay.classList.contains('leaving')) {
        e.preventDefault();
        closeGlobalSearch();
        return;
      }
      if (!settingsOverlay.classList.contains('hidden') || $('.overlay:not(.hidden)') || $('dialog[open]')) return;
      e.preventDefault();
      openGlobalSearch();
      return;
    }
    if (!settingsOverlay.classList.contains('hidden') || $('.overlay:not(.hidden)') || $('dialog[open]')) return;
    if (e.key === '\\') {
      e.preventDefault();
      workbench.toggleInspector();
    }
  });
  queueWorkbenchView();
})();
