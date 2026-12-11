// 输入区交互：权限控制弹层 / 模型选择弹层 / 发送按钮两态
// 权限：只读 / 请求 / 自主；点击空白处关闭弹层
(function () {
  // ---------- 工具 ----------
  function $(sel) { return document.querySelector(sel); }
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
    // 关闭弹层时若正处于滑块拖动中（Esc / 点击外部），复位拖动状态，
    // 否则下次 pointerup 会误吸附一次档位。
    if (slider && slider.classList.contains('dragging')) {
      slider.classList.remove('dragging');
      dragRatio = null;
    }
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

  // ---------- 皮肤（最高思考强度特效）----------
  let skin = localStorage.getItem('cf_skin') === 'forge' ? 'forge' : 'meteor';

  // 强度颜色：随皮肤取不同色相带（meteor 蓝→粉紫；forge 金→橙红，升温感）
  function intensityColor(ratio) {
    const hue = skin === 'forge' ? 45 - ratio * 33 : 207 + ratio * (330 - 207);
    return 'hsl(' + hue.toFixed(0) + ' 85% 60%)';
  }
  // 填充渐变：左端深、右端（滑块处）亮，像视频里发热的一端
  function fillGradient(ratio) {
    const c = intensityColor(ratio);
    return skin === 'forge'
      ? 'linear-gradient(90deg, hsl(12 78% 46%), ' + c + ')'
      : 'linear-gradient(90deg, hsl(207 88% 58%), ' + c + ')';
  }

  // ---------- 模型选择 ----------
  let model = '';          // 当前配置的模型（由 /api/config 拉取）
  let modelName = '';      // 模型显示名（后端 display_name 参数，缺省用 id）
  let modelInLib = true;   // 生效模型是否仍在模型库中（库被删空 → 界面提示重新配置）
  let thinkingSpec = null; // 上游思考分级规格（steps/range/none)
  let thinkingVal = '';    // 当前思考参数原值（枚举或 budget 数字）
  let modelsLoaded = false;
  let modelChoices = [];   // 模型库快照（/api/models/list 脱敏列表）：对话框弹层据此列出全部可选模型
  let pinnedModels = [];   // 固定在快切区的常用模型 ID 列表
  let sessionID = '';      // 当前视图会话 ID（由会话切换/创建逻辑维护，提前声明避免初始化 TDZ）
  let sessionModelId = ''; // 当前会话绑定的独立模型 ID（空 = 跟随全局默认）
  let sessionModelName = '';
  let modelSwitchScope = 'session'; // session（仅本会话） | global（全局默认）
  const lastSeqBySession = new Map(); // 每个会话已接收到的最新 event_seq（重连补放用）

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
    if (!thinkingSpec || thinkingSpec.mode === 'none' || !thinkingVal) return;
    try { localStorage.setItem(thinkingStorageKey(thinkingSpec), thinkingVal); } catch (_) { /* 隐私模式等：忽略 */ }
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

  // 从后端拉取配置：模型 + 模型库 + 思考分级规格（首次展开时执行一次）
  async function loadModels() {
    if (modelsLoaded) return;
    modelsLoaded = true;
    try {
      const res = await fetch('/api/config');
      if (res.ok) {
        const cfg = await res.json();
        model = (cfg.model || '').trim();
        modelName = (cfg.display_name || cfg.model_display_name || '').trim(); // 预留显示名字段
        modelInLib = cfg.model_in_library !== false; // 缺省 true 兼容旧后端
        thinkingSpec = cfg.thinking || { mode: 'none' };
        thinkingVal = pickThinking(thinkingSpec);
      }
    } catch (_) { /* 拉取失败按无模型处理 */ }
    await fetchModelChoices();
    buildSlider();
    renderModelBtn();
    renderModelPop();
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
      if (hit) return hit.label || capitalizeFirst(hit.value);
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
    modelList.innerHTML = '';
    const effectiveScope = sessionID ? modelSwitchScope : 'global';
    const currentTargetId = (effectiveScope === 'session' && sessionModelId) ? sessionModelId : model;
    const activeInLib = !!currentTargetId && (!!sessionModelId || modelInLib);
    const activeEntry = activeInLib ? modelChoices.find(function (m) { return m.id === currentTargetId; }) : null;
    const activeProvId = activeEntry ? activeEntry.provider_id : '';

    // ---- 切换范围选择（仅本会话 / 全局默认）----
    if (sessionID && modelChoices.length) {
      const scopeBar = document.createElement('div');
      scopeBar.className = 'pop-scope-bar';
      [
        { k: 'session', label: '仅本会话', tip: '只切换当前对话使用的模型，不影响全局默认与后台会话' },
        { k: 'global', label: '全局默认', tip: '修改新会话与未绑定会话的默认模型' },
      ].forEach(function (it) {
        const sb = document.createElement('button');
        sb.type = 'button';
        sb.className = 'pop-scope-btn' + (effectiveScope === it.k ? ' active' : '');
        sb.textContent = it.label;
        sb.title = it.tip;
        sb.addEventListener('click', function (e) {
          e.stopPropagation();
          modelSwitchScope = it.k;
          renderModelPop();
        });
        scopeBar.appendChild(sb);
      });
      modelList.appendChild(scopeBar);
    }

    // ---- 常用固定模型快捷条 ----
    const validPinned = pinnedModels
      .map(function (id) { return modelChoices.find(function (m) { return m.id === id; }); })
      .filter(Boolean);
    if (validPinned.length) {
      const pinBar = document.createElement('div');
      pinBar.className = 'pop-pinned-bar';
      const pinLbl = document.createElement('div');
      pinLbl.className = 'pop-pinned-label';
      pinLbl.textContent = '常用模型';
      pinBar.appendChild(pinLbl);
      validPinned.forEach(function (m) {
        const chip = document.createElement('button');
        chip.type = 'button';
        const isSel = currentTargetId === m.id;
        chip.className = 'pop-pin-chip' + (isSel ? ' selected' : '');
        chip.textContent = m.name || m.id;
        chip.title = (m.name || m.id) + '（' + m.id + '）';
        chip.addEventListener('click', function () {
          if (effectiveScope === 'session' && sessionID) switchSessionModel(m.id);
          else switchActiveModel(m.id);
        });
        pinBar.appendChild(chip);
      });
      modelList.appendChild(pinBar);
    }

    // 供应商列表**从 modelChoices 推导**，不依赖 providersCache。
    // ⚠️ providersCache 只在设置页 loadLibrary() 时填充，主界面从没加载过它 ——
    // 早先直接用 providersCache，结果顶段供应商行在主界面**根本不渲染**（实测为 null）。
    // 从模型条目推导还有个好处：只列出真正挂了模型的供应商，没有空条目。
    const provList = [];
    const seenProv = {};
    modelChoices.forEach(function (m) {
      const id = m.provider_id || '';
      const key = id || ('\u0000orphan\u0000' + (m.id || ''));
      if (seenProv[key]) return;
      seenProv[key] = 1;
      provList.push({ id: id, name: m.provider_name || '' });
    });

    // 当前显示的供应商：用户在弹层里挑的 → 失效则退回当前生效模型的供应商 → 再退回第一个
    const curProvId = modelProvFilter || activeProvId || (modelChoices[0] && modelChoices[0].provider_id) || '';
    const curProv = provList.find(function (p) { return p.id === curProvId; }) || null;

    // ---- 顶部：供应商行（独立的一段，可点击切换）----
    if (provList.length) {
      const provRow = document.createElement('button');
      provRow.type = 'button';
      provRow.className = 'pop-prov-row';
      const lbl = document.createElement('span');
      lbl.className = 'pop-prov-label';
      lbl.textContent = '供应商';
      const nm = document.createElement('span');
      nm.className = 'pop-prov-name';
      nm.textContent = (curProv && (curProv.name || curProv.id)) || '未选择';
      const arrow = document.createElement('span');
      arrow.className = 'pop-prov-arrow';
      arrow.textContent = provListOpen ? '▴' : '▾';
      provRow.appendChild(lbl);
      provRow.appendChild(nm);
      provRow.appendChild(arrow);
      provRow.addEventListener('click', function (e) {
        e.stopPropagation();
        provListOpen = !provListOpen;
        renderModelPop();
      });
      modelList.appendChild(provRow);

      // 展开时列出所有供应商，选中的高亮 —— 点一个就切 filter 并收起
      if (provListOpen) {
        const list = document.createElement('div');
        list.className = 'pop-prov-list';
        provList.forEach(function (p) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'pop-prov-item' + (p.id === curProvId ? ' selected' : '');
          item.textContent = p.name || p.id;
          item.addEventListener('click', function (e) {
            e.stopPropagation();
            modelProvFilter = p.id;
            provListOpen = false;
            renderModelPop();
          });
          list.appendChild(item);
        });
        modelList.appendChild(list);
      }
    }

    // ---- 模型列表：只显示当前供应商下的 ----
    const filtered = modelChoices.filter(function (m) {
      return !curProvId || m.provider_id === curProvId;
    });
    // 当前列表已经全在同一供应商下，组内不必重复供应商名 —— 只在首条显示
    let lastProvName = '';
    filtered.forEach(function (m) {
      const row = document.createElement('div');
      row.className = 'pop-opt-row';
      const b = document.createElement('button');
      b.type = 'button';
      const active = activeInLib && m.id === currentTargetId;
      b.className = 'pop-opt' + (active ? ' selected' : '');
      b.dataset.model = m.id;
      if (m.provider_name && m.provider_name !== lastProvName) {
        const pv = document.createElement('span');
        pv.className = 'pop-opt-prov';
        pv.textContent = m.provider_name;
        b.appendChild(pv);
      }
      lastProvName = m.provider_name || lastProvName;
      const nm = document.createElement('span');
      nm.className = 'pop-opt-name';
      nm.textContent = m.name || m.id;
      b.appendChild(nm);
      const caps = [m.vision ? '视觉' : '', m.ctx_in ? fmtTokens(m.ctx_in) + ' ctx' : ''].filter(Boolean);
      if (caps.length) {
        const badge = document.createElement('span');
        badge.className = 'wb-model-cap';
        badge.textContent = caps.join(' · ');
        b.appendChild(badge);
      }
      b.title = (m.provider_name ? m.provider_name + ' ↓ ' : '') + (m.name || m.id) + '（' + m.id + '）';
      if (!active) {
        b.addEventListener('click', function () {
          if (effectiveScope === 'session' && sessionID) switchSessionModel(m.id);
          else switchActiveModel(m.id);
        });
      }
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      const isPinned = pinnedModels.indexOf(m.id) >= 0;
      pinBtn.className = 'pop-pin-toggle' + (isPinned ? ' pinned' : '');
      pinBtn.textContent = isPinned ? '已固定' : '固定';
      pinBtn.title = isPinned ? '从常用快捷区取消固定' : '固定到常用快捷区';
      pinBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        togglePinnedModel(m.id);
      });
      row.appendChild(b);
      row.appendChild(pinBtn);
      modelList.appendChild(row);
    });

    if (sessionID && sessionModelId) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'pop-reset-session';
      resetBtn.textContent = '恢复跟随全局默认（' + (modelName || model || '默认') + '）';
      resetBtn.addEventListener('click', function () { switchSessionModel(''); });
      modelList.appendChild(resetBtn);
    }

    // 提示行：优先级 库为空 > 当前供应商下没模型 > 当前生效模型不在库
    if (!modelChoices.length) {
      const tip = document.createElement('div');
      tip.className = 'pop-tip';
      tip.textContent = '模型库为空，请在 设置 → 模型 → 添加模型 中添加';
      modelList.appendChild(tip);
    } else if (curProvId && !filtered.length) {
      const tip = document.createElement('div');
      tip.className = 'pop-tip';
      tip.textContent = '该供应商下还没有模型：点上方「供应商」换一个，或去 设置 → 模型 添加';
      modelList.appendChild(tip);
    } else if (!activeInLib) {
      const tip = document.createElement('div');
      tip.className = 'pop-tip';
      tip.textContent = model ? '当前模型已不在模型库中，请重新选择' : '请选择模型';
      modelList.appendChild(tip);
    }
    syncLevelUI(); // 同步思考强度滑条
  }

  // 会话级快速切模：只修改当前会话的模型绑定，不改全局默认、不影响其他会话。
  function switchSessionModel(id) {
    if (switchingModel || !sessionID) return;
    switchingModel = true;
    fetch('/api/sessions/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionID, model_id: id })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) {
        showBanner(d.error || '切换会话模型失败', 'error');
        return;
      }
      sessionModelId = (d.model_id || '').trim();
      sessionModelName = (d.display_name || sessionModelId || '').trim();
      if (d.context) renderCtxUsage(d.context);
      renderModelBtn();
      renderModelPop();
      hideWithAnim(modelPop);
      showBanner(sessionModelId
        ? ('当前会话已切换为 ' + (sessionModelName || sessionModelId))
        : '当前会话已恢复跟随全局默认模型', 'info');
    }).catch(function (e) {
      showBanner('切换会话模型失败：' + e, 'error');
    }).then(function () { switchingModel = false; });
  }

  function togglePinnedModel(id) {
    const next = pinnedModels.slice();
    const idx = next.indexOf(id);
    if (idx >= 0) next.splice(idx, 1);
    else next.push(id);
    fetch('/api/models/pinned', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ models: next })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok && Array.isArray(d.pinned)) {
        pinnedModels = d.pinned;
        renderModelPop();
      }
    }).catch(function () {});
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
      thinkingSpec = cfg.thinking || { mode: 'none' };
      thinkingVal = pickThinking(thinkingSpec); // 按协议恢复上次选择的档位（含「关闭」）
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
  let slider = null;
  let dragRatio = null; // 拖动中的连续位置（线性跟随）；模块级供 closeAllPops 复位
  // document 级拖动监听的清理句柄：buildSlider 每次重建时先移除旧监听，
  // 避免模型切换等重建场景下重复挂载、旧闭包误触发。
  let detachSliderDrag = null;
  function buildSlider() {
    if (detachSliderDrag) { detachSliderDrag(); detachSliderDrag = null; }
    const spec = thinkingSpec || { mode: 'none' };
    if (spec.mode === 'none') {
      levelList.innerHTML = '<div class="pop-tip">当前模型不支持思考强度</div>';
      slider = null;
      syncLevelUI = function () {};
      return;
    }
    if (spec.mode === 'steps') {
      slider = null;
      const wrap = document.createElement('div');
      wrap.className = 'wb-levels';
      const label = document.createElement('p');
      label.className = 'wb-levels-head';
      label.textContent = '思考档位';
      const group = document.createElement('div');
      group.className = 'wb-levels-grid';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', '思考档位');
      const buttons = (spec.steps || []).map(function (step) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = step.label || capitalizeFirst(step.value);
        btn.value = step.value;
        btn.addEventListener('click', function () {
          thinkingVal = btn.value;
          saveThinking();
          syncLevelUI();
          renderModelBtn();
        });
        return btn;
      });
      syncLevelUI = function () {
        buttons.forEach(function (btn) { btn.setAttribute('aria-pressed', String(btn.value === thinkingVal)); });
      };
      group.append(...buttons);
      wrap.append(label, group);
      levelList.replaceChildren(wrap);
      syncLevelUI();
      return;
    }
    const n = spec.mode === 'steps' ? (spec.steps || []).length : 9; // range 用 9 个刻度点示意
    let dots = '';
    for (let i = 0; i < n; i++) dots += '<div class="fs-dot" data-i="' + i + '"></div>';
    // 星尘粒子群（复刻 effort 滑杆填充内的流动光尘，持续向左漂移）：
    // dot=光点缓慢漂移 / streak=流星拖尾快速掠过，位置与节奏全部随机错开
    let dust = '';
    for (let i = 0; i < 16; i++) {
      dust += '<span class="fs-p dot" style="--x:' + (4 + Math.random() * 92).toFixed(1) +
        '%;--y:' + (3 + Math.random() * 12).toFixed(1) +
        'px;--s:' + (2 + Math.random() * 2).toFixed(1) +
        'px;--d:' + (1.6 + Math.random() * 2.2).toFixed(2) +
        's;--dl:' + (Math.random() * 2.5).toFixed(2) +
        's;--tv:' + (40 + Math.random() * 70).toFixed(0) + 'px"></span>';
    }
    for (let i = 0; i < 5; i++) {
      dust += '<span class="fs-p streak" style="--x:' + (10 + Math.random() * 88).toFixed(1) +
        '%;--y:' + (4 + Math.random() * 11).toFixed(1) +
        'px;--len:' + (18 + Math.random() * 20).toFixed(0) +
        'px;--d:' + (0.9 + Math.random() * 1.1).toFixed(2) +
        's;--dl:' + (Math.random() * 1.8).toFixed(2) +
        's;--tv:' + (70 + Math.random() * 60).toFixed(0) + 'px"></span>';
    }
    levelList.innerHTML =
      '<div class="level-slider-wrap">' +
      '<div class="fancy-slider' + (skin === 'forge' ? ' skin-forge' : '') + '" id="level-slider">' +
      '<div class="fs-track"><div class="fs-fill">' + dust + '</div>' + dots + '</div>' +
      '<div class="fs-thumb"><span class="fs-tip"></span></div>' +
      '</div></div>';
    slider = levelList.querySelector('#level-slider');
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
    dragRatio = null; // 拖动中的连续位置（线性跟随）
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
      dragRatio = hit.ratio;
      previewAt(dragRatio); // 线性跟随，不吸附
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
      dragRatio = hit.ratio;
      previewAt(dragRatio);
      tip.textContent = previewLabel(hit.v);
    }
    function onSliderUp(e) {
      if (!slider.classList.contains('dragging')) return;
      slider.classList.remove('dragging');
      dragRatio = null;
      // 松手：吸附最近档位（动画过渡），不关闭弹层
      const hit = nearestValue(e.clientX);
      thinkingVal = hit.v;
      saveThinking();
      syncLevelUI();
      renderModelBtn();
    }
    function onSliderCancel() {
      slider.classList.remove('dragging');
      dragRatio = null;
      syncLevelUI();
    }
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
  function renderMD(src) {
    if (!src) return '';
    const blocks = [];
    // 先抽取 fenced 代码块，避免内部被行内规则处理
    let t = src.replace(/```(\w*)\n?([\s\S]*?)(```|$)/g, function (_, lang, code) {
      blocks.push('<pre><code>' + escapeHtml(code) + '</code></pre>');
      return '\u0000B' + (blocks.length - 1) + '\u0000';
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
    t = t.replace(/\$(?!\s)([^\n$]*[^\s$])\$(?!\d)/g, function (_, tex) { return holdMath(tex, 'math-inline'); });
    t = t.replace(/\\\(([\s\S]+?)\\\)/g, function (_, tex) { return holdMath(tex, 'math-inline'); });
    t = escapeHtml(t);
    // 行内代码 / 粗斜体 / 链接
    t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    // 标题（h1-h4）
    t = t.replace(/^#### (.*)$/gm, '<h4>$1</h4>');
    t = t.replace(/^### (.*)$/gm, '<h3>$1</h3>');
    t = t.replace(/^## (.*)$/gm, '<h2>$1</h2>');
    t = t.replace(/^# (.*)$/gm, '<h1>$1</h1>');
    // 引用 / 分隔线
    t = t.replace(/^&gt; ?(.*)$/gm, '<blockquote>$1</blockquote>');
    t = t.replace(/^ {0,3}(---+|\*\*\*+)\s*$/gm, '<hr>');
    // 表格：表头行 + 分隔行（|---|:--:|）+ 数据行；支持 :--- / :--: / ---: 对齐。
    // 前后补空行，使其成为独立段落块，避免与相邻文本被并进同一个 <p>。
    t = t.replace(
      /(?:^|\n)(\|[^\n]*\|[ \t]*\n[ \t]*\|[ \t:|-]*-[ \t:|-]*\|[ \t]*(?:\n[ \t]*\|[^\n]*\|[ \t]*)*)/g,
      function (m, block) {
        const rows = block.trim().split('\n').map(function (r) {
          return r.trim().replace(/^\|/, '').replace(/\|$/, '')
            .split('|').map(function (c) { return c.trim(); });
        });
        if (rows.length < 2) return m;
        const aligns = rows[1].map(function (c) {
          const l = c.charAt(0) === ':';
          const r = c.charAt(c.length - 1) === ':';
          return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
        });
        function cell(tag, txt, i) {
          return '<' + tag + (aligns[i] ? ' style="text-align:' + aligns[i] + '"' : '') + '>' + txt + '</' + tag + '>';
        }
        let html = '<table><thead><tr>' +
          rows[0].map(function (c, i) { return cell('th', c, i); }).join('') + '</tr></thead>';
        const body = rows.slice(2);
        if (body.length) {
          html += '<tbody>' + body.map(function (r) {
            return '<tr>' + r.map(function (c, i) { return cell('td', c, i); }).join('') + '</tr>';
          }).join('') + '</tbody>';
        }
        return '\n\n' + html + '</table>\n\n';
      }
    );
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
      if (/^<(h\d|ul|ol|pre|blockquote|hr|table|\u0000B)/.test(s) || /^\u0000B\d+\u0000$/.test(s)) return s;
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
    const summary = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'ex-title';
    title.textContent = '已探索';
    const count = document.createElement('span');
    count.className = 'ex-count';
    summary.appendChild(title);
    summary.appendChild(count);
    const body = document.createElement('div');
    body.className = 'explore-body';
    g.appendChild(summary);
    g.appendChild(body);
    // 用户手动点过就记住：这个组此后不再被自动折叠/展开抢走控制权。
    g.addEventListener('toggle', function () {
      if (!g._auto) exploreUserToggled = true;
    });
    g._title = title;
    g._count = count;
    g._body = body;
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
    g._title.textContent = failed ? '已探索 ⚠' : '已探索';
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
    body.innerHTML = '';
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
    const icon = { pending: '○', in_progress: '◐', completed: '✓', cancelled: '✕' };
    list.forEach(function (t) {
      const row = document.createElement('div');
      row.className = 'todo-row';
      const i = document.createElement('span');
      i.className = 'todo-icon st-' + (icon[t.status] ? t.status : 'pending');
      i.textContent = icon[t.status] || '○';
      const txt = document.createElement('span');
      txt.className = 'todo-text' + (t.status === 'completed' || t.status === 'cancelled' ? ' done' : '');
      txt.textContent = t.content;
      row.appendChild(i);
      row.appendChild(txt);
      body.appendChild(row);
    });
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
    d.textContent = text;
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
  function renderUserText(container, text, opts) {
    const shorten = !opts || opts.shortenPath !== false;
    const parts = String(text).split(MENTION_SPLIT);
    parts.forEach(function (p) {
      if (!p) return;
      if (p.charAt(0) === '@' && p.length > 1) {
        const s = document.createElement('span');
        s.className = 'at-mention';
        const body = mentionBody(p);
        // 含路径分隔符 = 文件提及：气泡里只显示文件名（title 存完整路径）
        if (shorten && /[\\/]/.test(body)) {
          const name = body.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || body;
          s.textContent = '@' + name;
          s.title = body; // 悬浮看完整路径
        } else {
          // 气泡（shorten=true）顺手去掉可能的引号：`@"a b.txt"` → `@a b.txt`。
          // ⚠️ 输入框镜像层必须**逐字原样**（textarea 里就是带引号的），否则会与真实文字错位。
          s.textContent = shorten ? '@' + body : p;
        }
        container.appendChild(s);
      } else {
        container.appendChild(document.createTextNode(p));
      }
    });
  }
  function addUser(text) {
    lastReply = '';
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
    d.textContent = text;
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
    d.textContent = text;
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
    row.dataset.state = tool.status;
    row.classList.remove('running');
    row.querySelector('.tool-spinner')?.remove();
    if (command && command.exit !== null) {
      const tag = document.createElement('span');
      tag.className = 'wb-tool-tag ' + (command.exit === 0 ? 'exit-ok' : 'exit-error');
      tag.textContent = 'exit ' + command.exit;
      row.appendChild(tag);
    }
    const duration = command && command.duration !== null ? command.duration : tool.historical ? null : Math.round(performance.now() - tool.started);
    if (duration !== null) {
      const tag = document.createElement('span');
      tag.className = 'wb-tool-tag';
      tag.textContent = duration >= 1000 ? (duration / 1000).toFixed(1) + ' s' : duration + ' ms';
      row.appendChild(tag);
    }
    if (failed) {
      row.classList.add('denied');
      const mark = document.createElement('span');
      mark.className = 'tool-denied wb-tool-tag';
      const error = String(result.error || (command && command.note) || '工具没有成功完成');
      mark.textContent = error.includes('审批超时') ? '审批超时' : error.includes('用户拒绝') ? '已拒绝' : '未成功';
      mark.title = error;
      row.appendChild(mark);
      row.querySelectorAll('.diffstat').forEach(function (stat) { stat.remove(); });
    }
    if (command && command.output.trim() && !tool.historical) {
      const tail = document.createElement('pre');
      tail.className = 'wb-command-tail';
      tail.textContent = command.output.trimEnd().split('\n').slice(-3).join('\n').slice(-1500);
      row.after(tail);
    }
    if (exploreGroup) updateExploreSummary(exploreGroup);
    workbench?.setTool(tool);
  }

  function finishToolRows() {
    for (const row of activeTools.values()) {
      row.classList.remove('running');
      row.querySelector('.tool-spinner')?.remove();
      row.dataset.state = 'unknown';
      row._wbTool.status = 'unknown';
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
    const spinner = document.createElement('span');
    spinner.className = 'tool-spinner';
    const label = document.createElement('span');
    label.className = 'wb-tool-label';
    label.textContent = text;
    row.append(spinner, label);
    const stats = opts.stats;
    if (stats) {
      for (const [n, sign, className] of [[stats.added, '+', 'add'], [stats.removed, '−', 'del']]) {
        if (!n) continue;
        const stat = document.createElement('span');
        stat.className = 'diffstat ' + className;
        stat.textContent = sign + n;
        row.appendChild(stat);
      }
    }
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
    d.textContent = text;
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
      const badge = document.createElement('span');
      badge.className = 'sub-badge';
      const label = document.createElement('span');
      label.className = 'sub-label';
      const detail = document.createElement('span');
      detail.className = 'sub-detail';
      card.appendChild(badge);
      card.appendChild(label);
      card.appendChild(detail);
      card.title = '';
      ensureCol().appendChild(card);
      subagentCards.set(id, card);
    }
    const badge = card.querySelector('.sub-badge');
    const label = card.querySelector('.sub-label');
    const detail = card.querySelector('.sub-detail');
    card.dataset.status = status;
    // mode → 徽标文案。加 verify（目标模式的审查者复用同一套卡片）：
    // 原来只有 implement/探索两个分支，`verify` 会被显示成「探索」——
    // 卡片上写着「探索 · goal-verify」比不写还让人困惑。
    const MODE_LABEL = { implement: '实现', explore: '探索', verify: '验证' };
    badge.textContent = (MODE_LABEL[sa.mode] || '探索') + ' · ' + id;
    if (sa.detail) detail.textContent = sa.detail;
    if (sa.summary) card.title = sa.summary; // 悬浮查看摘要全文
    // 终态标头：完成/失败替换 detail 行文案
    if (status === 'completed' && sa.summary) {
      detail.textContent = sa.summary.length > 120 ? sa.summary.slice(0, 120) + '…' : sa.summary;
    }
    if (status === 'failed' && sa.summary) {
      detail.textContent = '失败：' + (sa.summary.length > 100 ? sa.summary.slice(0, 100) + '…' : sa.summary);
    }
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
      retryEl.title = '点击展开/收起完整错误信息';
      const label = document.createElement('span');
      label.className = 'retry-label';
      const more = document.createElement('span');
      more.className = 'retry-more';
      more.textContent = '详情';
      const detail = document.createElement('span');
      detail.className = 'retry-reason';
      retryEl.appendChild(label);
      retryEl.appendChild(more);
      retryEl.appendChild(detail);
      // 点击切换显示/隐藏完整错误原因
      retryEl.addEventListener('click', function () {
        detail.classList.toggle('show');
        more.textContent = detail.classList.contains('show') ? '收起' : '详情';
      });
      ensureCol().appendChild(retryEl);
      scrollBottom();
    }
    // 主文案每轮重试都刷新（次数与原因都会变），完整原因留给点击展开
    retryEl.querySelector('.retry-label').textContent = '请求失败，正在重试…' + times;
    retryEl.querySelector('.retry-reason').textContent = '原因：' + (reason || '未知错误');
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
    host.innerHTML = '';
    host.classList.add('visible');
    host.classList.toggle('multi-page', (spec.pages || []).length > 1);
    if ((spec.pages || []).length === 1 && spec.pages[0].options.length <= 1) {
      host.classList.remove('multi-page');
    }

    let pageIdx = 0;
    const pages = spec.pages || [{ options: spec.options || [] }];

    const header = document.createElement('div');
    header.className = 'ap-header';
    const title = document.createElement('span');
    title.className = 'ap-title';
    title.textContent = spec.title || '选择操作';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ap-close';
    close.textContent = '×';
    close.title = '关闭';
    close.addEventListener('click', function () { hideActionPanel(); });
    header.appendChild(title);
    header.appendChild(close);

    const body = document.createElement('div');
    body.className = 'ap-body';

    const foot = document.createElement('div');
    foot.className = 'ap-foot';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ap-input';
    input.placeholder = spec.placeholder || '';
    input.autocomplete = 'off';
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'ap-go';
    go.textContent = '发送';
    foot.appendChild(input);
    foot.appendChild(go);

    const pagesRow = document.createElement('div');
    pagesRow.className = 'ap-pages';

    function draw() {
      body.innerHTML = '';
      pagesRow.innerHTML = '';
      const page = pages[pageIdx] || { options: [] };
      (page.options || []).forEach(function (opt) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ap-opt' + (opt.primary ? ' primary' : '');
        b.textContent = opt.label;
        b.addEventListener('click', function () { handleOption(opt); });
        body.appendChild(b);
      });
      if (pages.length > 1) {
        host.classList.add('multi-page');
        pages.forEach(function (p, i) {
          const dot = document.createElement('span');
          dot.className = 'ap-dot' + (i === pageIdx ? ' on' : '');
          dot.addEventListener('click', function () { pageIdx = i; draw(); });
          pagesRow.appendChild(dot);
        });
      }
      if (page.title) title.textContent = page.title; else if (spec.title) title.textContent = spec.title;
    }
    function handleOption(opt) {
      if (opt.value !== undefined) {
        hideActionPanel();
        if (opt.onPick) opt.onPick(opt.value);
        return;
      }
      // send 型：把 {input} 替换为用户输入框内容（无输入则原样发送）
      const extra = input.value.trim();
      const text = (opt.send || '').replace(/\{input\}/g, extra || '');
      if (!text) { input.focus(); return; }
      hideActionPanel();
      sendAsUserText(text);
    }
    // 底部输入「发送」：触发当前页所有 send 型 option（用{input}替换的发送完整文案）
    go.addEventListener('click', function () {
      const cur = pages[pageIdx] || {};
      const opt = (cur.options || []).filter(function (o) { return o.send !== undefined; })[0];
      if (!opt) { hideActionPanel(); return; }
      handleOption(opt);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); go.click(); }
    });

    draw();
    host.appendChild(header);
    host.appendChild(body);
    foot.classList.toggle('has-input', true);
    host.classList.toggle('has-input', typeof spec.placeholder === 'string' && spec.placeholder !== '');
    if (host.classList.contains('has-input')) host.appendChild(foot);
    if (pages.length > 1) host.appendChild(pagesRow);
    input.focus();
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

  // 回复结束后的操作栏：复制 / 模型名 / 重新生成
  function addActions(replyText) {
    const col = ensureCol();
    const goal = lastAddedUserRow();
    const records = [];
    let resultBody = null;
    for (let item = goal ? goal.nextElementSibling : col.firstElementChild; item; item = item.nextElementSibling) {
      if (item.classList.contains('msg-actions')) return;
      if (item._wbTool) records.push(item._wbTool);
      if (item.classList.contains('msg-assistant')) resultBody = item;
    }
    const lastStatus = taskStatuses.get(sessionID);
    if (resultBody && lastStatus !== 'error' && lastStatus !== 'cancelled') resultBody.classList.add('wb-result-body');
    const files = new Set(records.filter(t => t.path && t.status === 'success').map(t => t.path));
    const commands = records.filter(t => t.kind === 'terminal' && t.exit != null);
    if (files.size || commands.length) {
      const summary = document.createElement('div');
      summary.className = 'wb-turn-summary';
      const heading = document.createElement('strong');
      heading.textContent = '执行记录';
      summary.appendChild(heading);
      if (files.size) {
        const changes = document.createElement('button');
        changes.type = 'button';
        changes.className = 'wb-button';
        changes.textContent = files.size + ' 个文件有写入操作';
        changes.addEventListener('click', function () { workbench?.showInspector('changes'); });
        summary.appendChild(changes);
      }
      if (commands.length) {
        const terminal = document.createElement('button');
        terminal.type = 'button';
        terminal.className = 'wb-button';
        terminal.textContent = commands.filter(t => t.exit === 0).length + ' / ' + commands.length + ' 条命令退出码为 0';
        terminal.addEventListener('click', function () { workbench?.showInspector('terminal'); });
        summary.appendChild(terminal);
      }
      col.appendChild(summary);
    }
    const bar = document.createElement('div');
    bar.className = 'msg-actions';

    // 复制
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'act-btn';
    copy.title = '复制';
    copy.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copy.addEventListener('click', function () {
      navigator.clipboard.writeText(replyText).then(function () {
        copy.classList.add('done');
        setTimeout(function () { copy.classList.remove('done'); }, 1200);
      });
    });

    // 模型名（后端将提供 display_name，缺省用模型 id）
    const chip = document.createElement('span');
    chip.className = 'act-model';
    chip.textContent = modelName || model || '--';
    chip.title = model || '';

    // 重新生成
    const regen = document.createElement('button');
    regen.type = 'button';
    regen.className = 'act-btn';
    regen.title = '重新生成';
    regen.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
    regen.addEventListener('click', function () {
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
      currentTextEl = null; textBuffer = '';
      reasonEl = null; reasonBuffer = '';
      lastReply = '';
      msgCol = col || null;
      wsSend({
        type: 'regenerate',
        session_id: sessionID,
        thinking: thinkingVal
      });
    });

    bar.appendChild(copy);
    bar.appendChild(chip);
    bar.appendChild(regen);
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
    const label = document.createElement('div');
    label.className = 'approval-text';
    label.textContent = '需要审批 · ' + toolPhrase(req.tool);
    if (req.subagent_id) {
      label.textContent += ' · 子任务 ' + req.subagent_id + (req.subagent_mode === 'implement' ? ' · 实现' : ' · 探索');
      wrap.classList.add('from-subagent');
    }
    wrap.appendChild(label);
    const details = CodeForgeWorkbench.jsonObject(req.detail);
    const action = details.command || details.path || req.action;
    if (action) {
      const preview = document.createElement('pre');
      preview.className = 'approval-preview';
      preview.textContent = String(action).slice(0, 2000);
      wrap.appendChild(preview);
    }
    if (req.reason) {
      const reason = document.createElement('span');
      reason.className = 'approval-reason';
      reason.textContent = req.reason;
      wrap.appendChild(reason);
    }

    const controls = document.createElement('div');
    controls.className = 'approval-btns';
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'approval-btn approve';
    allow.textContent = '允许一次';
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'approval-btn reject';
    deny.textContent = '拒绝';
    function decide(approved) {
      if (wrap.classList.contains('expired') || wrap.classList.contains('decided') || allow.disabled) return;
      if (!wsSend({ type: 'hitl_decision', approval_id: req.approval_id, approved: approved })) {
        showBanner('连接已断开，审批未提交。', 'error');
        return;
      }
      allow.disabled = true;
      deny.disabled = true;
      label.textContent = '正在提交审批决定…';
    }
    allow.addEventListener('click', function () { decide(true); });
    deny.addEventListener('click', function () { decide(false); });
    controls.append(allow, deny);
    if (req.diff) {
      const inspect = document.createElement('button');
      inspect.type = 'button';
      inspect.className = 'wb-button';
      inspect.textContent = '查看改动预览';
      inspect.addEventListener('click', function () {
        workbench?.openDiff({ path: details.path || req.action, diff: req.diff, preview: true });
      });
      controls.appendChild(inspect);
    }
    wrap.appendChild(controls);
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

  function expireApprovals() {
    for (const card of messagesEl.querySelectorAll('.msg-approval:not(.decided):not(.expired)')) {
      workbench?.resolveApproval(card.dataset.approvalId);
      card.classList.add('expired');
      card.querySelector('.approval-text').textContent = '审批已结束';
      card.querySelector('.approval-btns').remove();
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
  const uploadAliasWorkspace = new Map();
  let currentTextEl = null;   // 当前流式输出的助手段落
  let textBuffer = '';        // 当前段落的原始 markdown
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
  let runningSessions = new Set();
  const taskStatuses = new Map();
  // streams：每个会话「已流出但尚未落盘」的思考/正文片段，sessionID -> {reason, text}。
  // 分桶的原因：切到别的会话时那一会话仍在流式输出，帧照样到达。若只有一个
  // runText，别的会话的增量会污染当前这一屏；而 replayHistory 切回来时又会
  // 把这坨被污染的内容当作「本会话的未落盘片段」补上去 —— 刷新不但没修好，
  // 还把污染重新贴了一遍。
  const streams = new Map();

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
    const key = sid || sessionID;
    let s = streams.get(key);
    if (!s) { s = { reason: '', text: '' }; streams.set(key, s); }
    return s;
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
  let ctxUsage = null;   // 最近一次下发的上下文占用数据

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
    wrap.querySelector('.approval-text').textContent = ev.cancelled ? '审批已结束' : ev.approved ? '已允许本次操作' : '已拒绝本次操作';
    wrap.querySelector('.approval-btns').remove();
    wrap.classList.add(ev.cancelled ? 'expired' : 'decided');
  }

  function renderCtxUsage(d) {
    ctxUsage = d || null;
    workbench?.setContext(ctxUsage);
    if (ctxUsage && (!ctxUsage.session_id || ctxUsage.session_id === sessionID)) {
      sessionModelId = (ctxUsage.session_model_id || '').trim();
      sessionModelName = sessionModelId ? (ctxUsage.model || sessionModelId) : '';
      renderModelBtn();
    }
    const pct = ctxUsage ? Math.max(0, Number(ctxUsage.percent) || 0) : 0;
    ctxFill.style.width = Math.min(100, pct) + '%'; // 条宽封顶 100%，数字照实显示
    ctxPct.textContent = ctxUsage ? pct.toFixed(1) + '%' : '—';
    ctxMeter.classList.toggle('warn', pct >= 70 && pct < 90);
    ctxMeter.classList.toggle('danger', pct >= 90);
    ctxMeter.classList.toggle('compressed', !!(ctxUsage && ctxUsage.compressed));
    ctxMeter.title = '上下文使用：' + fmtTokens(ctxUsage && ctxUsage.used) + ' / ' +
      fmtTokens(ctxUsage && ctxUsage.budget) + ' tokens（' + pct.toFixed(1) + '%，达 100% 自动摘要压缩）';
    if (!ctxPop.classList.contains('hidden')) renderCtxPop();
  }

  function ctxRow(k, v) {
    const row = document.createElement('div');
    row.className = 'ctx-row';
    const kEl = document.createElement('span');
    kEl.className = 'k'; kEl.textContent = k;
    const vEl = document.createElement('span');
    vEl.className = 'v'; vEl.textContent = v; vEl.title = v;
    row.appendChild(kEl); row.appendChild(vEl);
    return row;
  }

  function renderCtxPop() {
    ctxPop.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'ctx-title';
    title.textContent = '上下文使用情况';
    ctxPop.appendChild(title);

    if (!ctxUsage) {
      const tip = document.createElement('div');
      tip.className = 'ctx-tip';
      tip.textContent = '暂无数据（当前没有活动会话）。';
      ctxPop.appendChild(tip);
      return;
    }
    const d = ctxUsage;
    const pct = Math.max(0, Number(d.percent) || 0);
    const summarized = Number(d.summarized) || 0;
    const hit = Number(d.cache_hit) || 0;
    const miss = Number(d.cache_miss) || 0;
    const hitRate = (hit + miss) > 0 ? (hit / (hit + miss) * 100).toFixed(1) + '%' : '—';
    const rows = [
      ['模型名称', d.model || d.model_id || '—'],
      ['上下文长度', d.window ? fmtTokens(d.window) + ' tokens' : '—'],
      ['已使用总 tokens', fmtTokens(d.total_tokens) + ' tokens'],
      ['缓存命中', fmtTokens(hit) + ' tokens'],
      ['缓存未命中', fmtTokens(miss) + ' tokens'],
      ['平均缓存命中率', hitRate],
    ];
    rows.forEach(function (r) { ctxPop.appendChild(ctxRow(r[0], r[1])); });

    const level = pct >= 90 ? ' danger' : (pct >= 70 ? ' warn' : '');
    if (d.over_budget && !d.compressed) {
      const tip = document.createElement('div');
      tip.className = 'ctx-tip danger';
      tip.textContent = '已越过压缩线，正在压缩上下文…';
      ctxPop.appendChild(tip);
      return; // 自动压缩正在进行，别再点一次手动压缩
    }
    if (d.compressed) {
      const tip = document.createElement('div');
      tip.className = 'ctx-tip' + level;
      tip.textContent = '已压缩：前 ' + summarized +
        ' 条历史被压成摘要送入模型，完整历史仍保留在会话里（可正常回看）。';
      ctxPop.appendChild(tip);
    }
    ctxPop.appendChild(ctxCompressBox());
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
    const box = document.createElement('div');
    box.className = 'ctx-act';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-compress';
    btn.textContent = '立即压缩上下文';
    btn.title = '把较早的历史并入摘要，最近几轮保留原文；会调用一次模型生成摘要';
    const hint = document.createElement('div');
    hint.className = 'ctx-act-hint';
    hint.textContent = (ctxManualNoteFor === sessionID && ctxManualNote) ? ctxManualNote :
      '占比到 100% 时会自动压缩；也可以现在手动腾出窗口。';
    btn.addEventListener('click', function () { compressContextNow(btn, hint); });
    box.appendChild(btn);
    box.appendChild(hint);
    return box;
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
    thinkingEl.innerHTML = '等待模型响应<span class="dots"><i>.</i><i>.</i><i>.</i></span>';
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
      const summary = document.createElement('summary');
      summary.textContent = '思考过程';
      const preview = document.createElement('span');
      preview.className = 'wb-reason-preview';
      summary.appendChild(preview);
      const body = document.createElement('div');
      body.className = 'reason-body';
      // 贴底跟随：只有「用户主动滚动」才停（wheel/触摸/按住），滚回底部自动恢复。
      // 不能用 scroll 事件置位 —— 限高生效、内容增长等布局变化也会触发 scroll，
      // 那样一超过 10 行就会误判成「用户上翻」，从此不再自动滚动（历史 BUG）。
      body.addEventListener('wheel', function () { reasonPinned = true; }, { passive: true });
      body.addEventListener('touchmove', function () { reasonPinned = true; }, { passive: true });
      body.addEventListener('mousedown', function () { reasonPinned = true; });
      body.addEventListener('scroll', function () {
        if (body.scrollHeight - body.scrollTop - body.clientHeight <= 24) reasonPinned = false;
      }, { passive: true });
      reasonEl.appendChild(summary);
      reasonEl.appendChild(body);
      ensureCol().appendChild(reasonEl);
      reasonPinned = false;
    }
    return reasonEl.querySelector('.reason-body');
  }
  function appendReason(delta) {
    reasonBuffer += delta;
    const body = ensureReason();
    body.textContent = reasonBuffer;
    reasonEl.querySelector('.wb-reason-preview').textContent = reasonBuffer.trim().slice(-140);
    // 思考过程过长（>10 行）时收进「页内页」：限高 + 内部滚动，不撑长聊天列。
    body.classList.toggle('scroll', countLines(reasonBuffer) > 10);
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
      reasonEl.querySelector('.wb-reason-preview').remove();
      reasonEl = null;
    }
    reasonBuffer = '';
    reasonPinned = false;
  }
  function closeText() {
    currentTextEl = null;
    textBuffer = '';
  }
  function appendText(delta) {
    textBuffer += delta;
    lastReply += delta;
    if (!currentTextEl) {
      currentTextEl = document.createElement('div');
      currentTextEl.className = 'msg-assistant md';
      ensureCol().appendChild(currentTextEl);
    }
    currentTextEl.innerHTML = renderMD(textBuffer); // markdown 实时渲染
    scrollBottom();
  }

  // ---------- 项目 / 会话侧栏（SQLite 持久化）----------
  // 术语统一：左栏分组叫「项目」（键 = 会话的 workspace），分组内的条目叫「会话」。
  const sessionListEl = document.getElementById('session-list');
  let sessionsCache = []; // 最近一次 sessions 事件/列表（全部项目）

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
  function showInlineMenu(anchor, items) {
    closeInlineMenu();
    const menu = document.createElement('div');
    menu.className = 'inline-menu';
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = it.label;
      if (it.danger) b.className = 'danger';
      let confirmed = false;
      b.addEventListener('click', function () {
        if (it.confirmDelete && !confirmed) {
          confirmed = true;
          b.textContent = '确认删除';
          return;
        }
        closeInlineMenu();
        it.fn();
      });
      menu.appendChild(b);
    });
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
  function renderSessions(items) {
    sessionsCache = items || [];
    sessionListEl.innerHTML = '';
    if (!sessionsCache.length) {
      sessionListEl.innerHTML = '<li class="session-empty" style="cursor:default">暂无项目</li>';
      queueWorkbenchView();
      return;
    }
    // 分组（保持列表本身的更新时间倒序 → 组间按组内最新排序）
    const groups = new Map();
    sessionsCache.forEach(function (s) {
      const k = s.workspace || '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    });
    groups.forEach(function (list, ws) {
      const group = document.createElement('li');
      group.className = 'ws-group';
      const head = document.createElement('div');
      head.className = 'ws-group-head';
      // 显示名取组内任一条会话带下来的 workspace_name（同组必然一致）
      const groupName = wsDisplayName(ws, list[0] && list[0].workspace_name);

      // 折叠箭头（点击整行名称也可折叠）
      const fold = document.createElement('button');
      fold.type = 'button';
      fold.className = 'label-btn fold-btn';
      fold.title = '折叠/展开';
      const arrow = svgIcon('M6 9l6 6 6-6', 12);
      arrow.setAttribute('stroke', 'currentColor');
      arrow.setAttribute('fill', 'none');
      arrow.setAttribute('stroke-width', '2');
      arrow.setAttribute('stroke-linecap', 'round');
      arrow.setAttribute('stroke-linejoin', 'round');
      fold.appendChild(arrow);
      const folded = !!wsFolded[ws];
      if (folded) fold.classList.add('folded');

      // 📂 文件夹图标（SVG 描边式，颜色随文字，黑白灰不抢眼）
      const folder = document.createElement('span');
      folder.className = 'ws-folder';
      const fsvg = svgIcon('M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', 14);
      fsvg.setAttribute('stroke', 'currentColor');
      fsvg.setAttribute('fill', 'none');
      fsvg.setAttribute('stroke-width', '2');
      fsvg.setAttribute('stroke-linecap', 'round');
      fsvg.setAttribute('stroke-linejoin', 'round');
      folder.appendChild(fsvg);

      const name = document.createElement('span');
      name.className = 'ws-name';
      name.textContent = groupName;
      name.title = ws || '新项目'; // 悬浮看真实工作区路径

      function toggleFold() {
        wsFolded[ws] = !wsFolded[ws];
        renderSessions(sessionsCache); // 重渲染保持状态
      }
      fold.addEventListener('click', function (e) { e.stopPropagation(); toggleFold(); });
      name.addEventListener('click', toggleFold);

      // ＋：给该项目新建会话（切换项目上下文后开新会话）
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'label-btn';
      add.title = '在此项目新建会话';
      add.textContent = '＋';
      add.addEventListener('click', function (e) {
        e.stopPropagation();
        newSessionInWorkspace(ws);
      });

      // 三点：重命名 / 归档 / 删除整个项目
      const dots = document.createElement('button');
      dots.type = 'button';
      dots.className = 'dots-btn';
      dots.title = '项目操作';
      const dotsvg = svgIcon(ICON_DOTS, 14);
      dotsvg.setAttribute('stroke', 'currentColor');
      dotsvg.setAttribute('fill', 'none');
      dotsvg.setAttribute('stroke-width', '2.4');
      dotsvg.setAttribute('stroke-linecap', 'round');
      dots.appendChild(dotsvg);
      dots.addEventListener('click', function (e) {
        e.stopPropagation();
        const items = [
          { label: '重命名', fn: function () { renameWorkspaceInline(dots, ws, name, groupName); } },
        ];
        // 只有设过自定义显示名才给「恢复默认名」：清掉 workspace_names 里的记录，
        // 回落按工作区路径末段显示（后端 new_name 传空串即清除）。
        if (list[0] && list[0].workspace_name) {
          items.push({ label: '恢复默认名', fn: function () { clearWorkspaceName(ws); } });
        }
        items.push({ label: '归档', fn: function () { archiveWorkspace(ws); } });
        items.push({ label: '删除项目', danger: true, confirmDelete: true, fn: function () {
          deleteWorkspace(ws);
        } });
        showInlineMenu(dots, items);
      });

      head.appendChild(fold);
      head.appendChild(folder); // 📂 项目文件夹图标
      head.appendChild(name);
      head.appendChild(add);    // ＋：在此项目新建会话
      head.appendChild(dots);   // ⋯：项目操作（重命名 / 归档 / 删除），收在最右
      group.appendChild(head);

      // 会话条目（组折叠时整组隐藏）
      if (!folded) {
        const ul = document.createElement('ul');
        ul.className = 'session-list';
        list.forEach(function (s) {
          const li = document.createElement('li');
          li.className = 'session-item'; // 三点定位/悬停规则只认这个类，别用 #session-list li
          li.dataset.id = s.id;
          li.tabIndex = 0;
          if (s.id === sessionID) {
            li.classList.add('active');
            li.setAttribute('aria-current', 'true');
          }
          li.textContent = s.title || '未命名会话';
          li.title = (s.title || '未命名会话') + '（' + (s.message_count || 0) + ' 条消息）';
          // 三点菜单（悬停浮现）：重命名 / 归档 / 删除
          const sdots = document.createElement('button');
          sdots.type = 'button';
          sdots.className = 'dots-btn';
          sdots.title = '会话操作';
          const sdsvg = svgIcon(ICON_DOTS, 13);
          sdsvg.setAttribute('stroke', 'currentColor');
          sdsvg.setAttribute('fill', 'none');
          sdsvg.setAttribute('stroke-width', '2.4');
          sdsvg.setAttribute('stroke-linecap', 'round');
          sdots.appendChild(sdsvg);
          sdots.addEventListener('click', function (e) {
            e.stopPropagation();
            showInlineMenu(sdots, [
              { label: '重命名', fn: function () { renameSessionInline(sdots, s); } },
              { label: '归档', fn: function () { archiveSession(s); } },
              { label: '永久删除', danger: true, confirmDelete: true, fn: function () { deleteSession(s); } },
            ]);
          });
          li.appendChild(sdots);
          if (runningSessions.has(s.id)) addRunBadge(li); // 正在运行的会话：转圈提示
          li.addEventListener('click', function () {
            if (s.id === sessionID) return;
            loadSession(s.id); // 运行中也允许切换：后台继续跑，只切视图
          });
          li.addEventListener('keydown', function (event) {
            if (event.target !== li || (event.key !== 'Enter' && event.key !== ' ')) return;
            event.preventDefault();
            li.click();
          });
          ul.appendChild(li);
        });
        group.appendChild(ul);
      }
      sessionListEl.appendChild(group);
    });
    queueWorkbenchView();
  }

  // 会话列表运行标记：正在运行的会话左侧加转圈；随 busy/idle 与列表重绘同步。
  function addRunBadge(li) {
    if (!li || li.querySelector('.session-spin')) return;
    const sp = document.createElement('span');
    sp.className = 'session-spin';
    sp.title = '正在运行';
    li.insertBefore(sp, li.firstChild);
    li.classList.add('running');
  }
  function syncRunBadges() {
    sessionListEl.querySelectorAll('.session-item').forEach(function (li) {
      const on = runningSessions.has(li.dataset.id);
      if (on) {
        addRunBadge(li);
      } else {
        li.classList.remove('running');
        const sp = li.querySelector('.session-spin');
        if (sp) sp.remove();
      }
    });
  }

  // 在指定工作区新建会话：该工作区成为当前工作区（发消息时挂在它下面）
  function newSessionInWorkspace(ws) {
    if (anyRunning()) return;
    if (ws && ws !== workspaceRoot) {
      // 先切换工作区，再新建会话（服务端 Create 挂当前工作区）。
      // ⚠️ 必须看 res.ok：目录已被删除时服务端会拒绝，若照样往下走，
      // 新会话会带着**没切换成功**的旧工作区落进上一个项目下（静默错位）。
      setWorkspace(ws).then(function (res) {
        if (!res.ok) {
          addError(res.error || ('无法切换到该项目的目录：' + ws));
          loadSessionList2(); // workspaceRoot 回滚成服务端真实状态
          return;
        }
        doNewSession();
      });
    } else {
      doNewSession();
    }
  }
  function doNewSession() {
    if (sending || workspaceChanging || sessionChanging) { addInfo('正在发送或切换，请稍候'); return; }
    if (!wsSend({ type: 'new_session', title: '' })) return;
    composerEpoch++;
    sessionChanging = true;
    clearViewState(); // 新会话：连 lastUserText 一起清
    sessionID = ''; // 等服务端 session 事件回填
    sessionModelId = '';
    sessionModelName = '';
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

  function openNewProjectDialog() {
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
    npOverlay.innerHTML =
      '<div class="modal newproj-modal">' +
      '<h2>新建项目</h2>' +
      '<label class="np-field"><span class="np-label">项目名</span>' +
      '<input id="np-name" type="text" placeholder="默认取文件夹名，未选目录则为「新项目」" maxlength="60"></label>' +
      '<div class="np-field"><span class="np-label">工作区</span>' +
      '<div class="np-ws-row">' +
      '<span id="np-ws-path"></span>' +
      '<button type="button" id="np-ws-pick" class="np-btn">选择文件夹…</button>' +
      '<button type="button" id="np-ws-clear" class="np-btn" hidden>清除</button>' +
      '</div></div>' +
      '<div class="np-field"><span class="np-label">默认权限</span>' +
      '<div class="np-seg" id="np-perm-seg">' +
      '<button type="button" data-perm="readonly">只读</button>' +
      '<button type="button" data-perm="ask">请求</button>' +
      '<button type="button" data-perm="accept_edits">编辑自动</button>' +
      '<button type="button" data-perm="auto">自主</button>' +
      '</div></div>' +
      '<div class="modal-actions">' +
      '<span id="np-error" class="np-error"></span>' +
      '<button type="button" id="np-cancel" class="np-btn">取消</button>' +
      '<button type="button" id="np-create" class="np-btn primary">创建</button>' +
      '</div></div>';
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

  function confirmNewProject() {
    if (npEl('np-create').disabled) return;
    if (pendingUploads || sending || workspaceChanging || sessionChanging) {
      setNpError('文件上传、发送或切换尚未完成，请稍候');
      return;
    }
    const name = npEl('np-name').value.trim();
    npEl('np-create').disabled = true;
    setNpError('');
    // ⚠️ 先清 sessionID 再切工作区：setWorkspace 会把「无工作区的当前会话」挂到新工作区下
    //（见其内部逻辑），旧会话会被错误吸进新项目组。失败时再回滚，会话区保持原样。
    const prevSession = sessionID;
    sessionID = '';
    setWorkspace(npWs).then(function (res) {
      if (!res.ok) {
        sessionID = prevSession; // 切换失败：只在弹窗里报错，不破坏当前对话
        npEl('np-create').disabled = false;
        setNpError(res.error || '切换工作区失败');
        loadSessionList2(); // workspaceRoot 回滚成服务端真实状态
        return;
      }
      const jobs = [];
      // 项目显示名（可选）：写入 workspace_names 表，侧栏分组即显示该名
      if (name) {
        jobs.push(fetch('/api/workspaces', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspace: npWs, new_name: name })
        }).catch(function () {}));
      }
      // 默认权限：只在用户改了打开时的值才提交（服务端权威，改完同步输入区的权限按钮）
      if (npPerm !== npPermInit) {
        jobs.push(fetch('/api/perm', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: npPerm })
        }).then(function () {
          if (window.CodeForgePerm) window.CodeForgePerm.refresh();
        }).catch(function () {}));
      }
      Promise.all(jobs).then(function () {
        doNewSession(); // 清空对话区 + WS new_session（挂在刚切好的工作区下；sessions 事件会带出新分组名）
        hideWithAnim(npOverlay);
      });
    }).catch(function () { // 网络断开等：fetch 本身失败
      sessionID = prevSession;
      npEl('np-create').disabled = false;
      setNpError('无法连接服务端，请重试');
      loadSessionList2();
    });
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
    thOverlay.innerHTML =
      '<div class="modal termux-modal">' +
      '<div class="th-top">' +
      '<button type="button" id="th-skip" class="th-link">跳过</button>' +
      '<button type="button" id="th-never" class="th-link">不再提示</button>' +
      '</div>' +
      '<h2>建议安装工具</h2>' +
      '<div class="th-body">为了更好地使用 CodeForge，建议您安装以下工具：<b>termux-tools</b>' +
      '<div class="th-desc">提供 termux-open-url（自动打开浏览器）与 termux-setup-storage（授权访问手机存储）。' +
      '安装完成后会自动运行一次存储授权，请在弹出的系统对话框中允许；安装过程在后台进行，不影响当前使用。</div></div>' +
      '<div class="modal-actions">' +
      '<span id="th-error" class="np-error"></span>' +
      '<button type="button" id="th-install" class="np-btn primary">安装</button>' +
      '</div></div>';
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

  // 内联重命名输入（无浏览器 prompt）：原位替换为输入框 + ✓
  function attachInlineRename(anchor, current, apply) {
    closeInlineMenu();
    const parent = anchor.parentElement;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = current;
    input.style.cssText = 'flex:1;min-width:0;font-size:12.5px;font-family:inherit;' +
      'border:1px solid var(--accent);border-radius:6px;padding:3px 6px;background:var(--bg);color:var(--text)';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'label-btn';
    ok.textContent = '✓';
    ok.title = '确认';
    parent.textContent = '';
    parent.appendChild(input);
    parent.appendChild(ok);
    input.focus();
    input.select();
    function done() {
      const v = input.value.trim();
      apply(v || current);
    }
    ok.addEventListener('click', done);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') done();
      if (e.key === 'Escape') renderSessions(sessionsCache);
    });
  }
  function renameSessionInline(anchor, s) {
    attachInlineRename(anchor, s.title || '', function (v) {
      fetch('/api/sessions', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: s.id, title: v })
      }).then(function () { loadSessionList(); });
    });
  }
  function renameWorkspaceInline(anchor, ws, nameEl, currentName) {
    closeInlineMenu();
    // 只把项目名替换为输入框，不清空组头（保留箭头/三点/加号）。
    // 预填当前**显示名**：重命名只改显示名，改回原样也不会有副作用。
    const input = document.createElement('input');
    input.type = 'text';
    input.value = currentName || wsDisplayName(ws);
    input.style.cssText = 'flex:1;min-width:0;font-size:12px;font-family:inherit;' +
      'border:1px solid var(--accent);border-radius:6px;padding:2px 5px;background:var(--bg);color:var(--text)';
    const done = function () {
      const v = input.value.trim();
      if (!v) { renderSessions(sessionsCache); return; }
      fetch('/api/workspaces', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: ws, new_name: v })
      }).then(function (r) { return r.json(); }).then(function () {
        loadSessionList();
        loadSessionList2(); // 刷新工作区标签（若当前工作区被改）
      });
    };
    nameEl.textContent = '';
    nameEl.appendChild(input);
    input.focus();
    input.select();
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') done();
      if (e.key === 'Escape') renderSessions(sessionsCache);
    });
    input.addEventListener('blur', done);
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
    composerEpoch++;
    sessionChanging = true;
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
    // 切会话保留 lastUserText（重新生成要用），其余引用一律作废
    clearViewState({ keepLastUser: true });
    sessionID = ev.session_id || '';
    // sessionID 换了才刷按钮：viewRunning()（当前视图是否在跑）刚变成真值，
    // 打断按钮的提示要据此标不标「（正在运行的会话）」。早先在 loadSession 里刷，
    // 那时 sessionID 还没换，提示恒为「不在当前视图」——切回正在跑的那个会话时
    // 仍然标着后台运行。
    syncSendBtn();

    (ev.messages || []).forEach(function (m) {
      if (m.role === 'assistant') currentStep++;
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
      if (st.text) appendText(st.text);
    }
    if (lastReply && !runningHere) addActions(lastReply);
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
  }

  // ---------- MCP 入口（仅查看；新增/启停/删除在 设置 → MCP 服务） ----------
  // 单个服务的一行明细文案（显示名在前、标识与端点退到后面）。
  // 侧栏汇总与设置页列表共用它，避免两处口径漂移。
  function mcpTitle(p) {
    return (p.display_name && p.display_name !== p.name
      ? p.display_name + '（' + p.name + '）' : p.name) +
      '：' + (p.description || '') +
      (p.endpoint ? '：' + p.endpoint : (p.command ? '：' + p.command + ' ' + (p.args || []).join(' ') : '')) +
      (p.enabled ? '（运行中）' : '（已启用但加载失败）');
  }
  // 左栏只报一个数：「已启用 N 个」。
  // 早先这里逐个列服务名，在窄侧栏（240px）里几个名字就把下面的项目列表顶出屏幕，
  // 而项目列表才是左栏的主体。明细（谁在跑 / 谁加载失败 / 端点是什么）挪到这一行
  // 的 title —— 悬停即可，不占垂直空间。
  function renderMcpList() {
    const list = document.getElementById('mcp-list');
    list.innerHTML = '';
    fetch('/api/plugins').then(function (r) { return r.json(); }).then(function (d) {
      const items = (d.items || []).filter(function (p) {
        return (p.type === 'mcp' || p.type === 'mcp-http') && p.configured;
      });
      if (!items.length) {
        list.innerHTML = '<li class="mcp-empty" style="cursor:default">尚未添加，见 设置 → MCP 服务</li>';
        return;
      }
      const on = items.filter(function (p) { return p.enabled; });
      const li = document.createElement('li');
      // on/off 复用 .mcp-list 既有圆点配色：全绿=都在跑，全灰=一个都没起来。
      li.className = 'mcp-count ' + (on.length ? 'on' : 'off');
      const dot = document.createElement('span');
      dot.className = 'dot';
      const nm = document.createElement('span');
      nm.className = 'mcp-n';
      nm.textContent = '已启用 ' + on.length + ' 个';
      li.title = '共 ' + items.length + ' 个 · 运行中 ' + on.length + ' 个 · 加载失败 ' + (items.length - on.length) + ' 个\n' +
        items.map(function (p) { return (p.enabled ? '● ' : '○ ') + mcpTitle(p); }).join('\n') +
        '\n新增 / 启停 / 删除：设置 → MCP 服务';
      li.appendChild(dot);
      li.appendChild(nm);
      list.appendChild(li);
    }).catch(function () {
      list.innerHTML = '<li class="mcp-empty" style="cursor:default">MCP 服务加载失败</li>';
    });
  }
  function togglePlugin(name, enabled) {
    fetch('/api/plugins', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, enabled: enabled })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.warning) addInfo(d.warning);
      renderMcpList();
      renderMcpSettings();
    });
  }
  function deletePlugin(name) {
    fetch('/api/plugins?name=' + encodeURIComponent(name), { method: 'DELETE' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        // 查 d.ok：删除失败时静默重绘会让界面显示「已删」而条目其实还在，
        // 用户无从察觉，只能反复点。
        if (d && d.ok === false) { addError('删除失败：' + (d.error || '未知错误')); return; }
        renderMcpList();
        renderMcpSettings();
      }).catch(function (e) { addError('删除失败：' + e); });
  }
  renderMcpList();

  // ---------- 设置 → MCP 服务：列表管理 + 新增表单 ----------
  function renderMcpSettings() {
    const box = document.getElementById('mcp-items');
    if (!box) return;
    box.innerHTML = '<div class="mi-empty">加载中…</div>';
    fetch('/api/plugins').then(function (r) { return r.json(); }).then(function (d) {
      const items = d.items || [];
      box.innerHTML = '';
      if (!items.length) {
        box.innerHTML = '<div class="mi-empty">还没有 MCP 服务，切到「添加服务」新建一个</div>';
        return;
      }
      items.forEach(function (p) {
        const row = document.createElement('div');
        row.className = 'model-item';
        // 三态：enabled=运行中（配置启用且进程已加载）；configured-only=启用但加载失败；
        // 都不是=已停用。按钮跟随配置态（configured），保证启用后一定出现「停用」。
        const icon = p.configured ? '⚡ ' : '⏸ ';
        const main = document.createElement('div');
        main.className = 'mi-main';
        const nm = document.createElement('div');
        nm.className = 'mi-name';
        // 显示名（中文别名）当主文案，英文标识退到小字行 —— 用户看到的是
        // 「并行搜索」而不是 parallel_search。真要定位/改配置时标识仍在一眼可见处。
        const label = p.display_name || p.name;
        nm.textContent = icon + label + '　' + p.type;
        if (p.display_name && p.display_name !== p.name) {
          const alias = document.createElement('span');
          alias.className = 'mi-alias';
          alias.textContent = p.name;
          nm.appendChild(alias);
        }
        const meta = document.createElement('div');
        meta.className = 'mi-id';
        const detail = p.command
          ? p.command + ' ' + (p.args || []).join(' ')
          : (p.endpoint || p.path || '');
        meta.textContent = detail + (p.description ? ' — ' + p.description : '');
        if (p.configured && !p.enabled) {
          meta.textContent += '　⚠ 已启用但进程未运行：常见原因为启动命令/参数错误或依赖缺失，可停用后修正再启用';
        }
        main.appendChild(nm);
        main.appendChild(meta);
        const badge = document.createElement('span');
        badge.className = 'mi-badge' + (p.enabled ? ' ok' : (p.configured ? ' err' : ''));
        badge.textContent = p.enabled ? '运行中' : (p.configured ? '加载失败' : '已停用');
        const acts = document.createElement('div');
        acts.className = 'mi-actions';
        function mkBtn(text, cls, fn) {
          const b = document.createElement('button');
          b.type = 'button'; b.textContent = text;
          if (cls) b.className = cls;
          b.addEventListener('click', fn);
          return b;
        }
        acts.appendChild(mkBtn(p.configured ? '停用' : '启用', 'apply', function () {
          togglePlugin(p.name, !p.configured);
        }));
        // 删除插件会从配置里移除该条目并停掉进程，原来配的能力就没了 ——
        // 与模型/供应商删除同级，必须原位二次确认（2026-09 审计：此处曾一点即删）。
        // 语义与 modelRowEl / 供应商详情一致：原位换成「确认删除 + 取消」。
        const delBtn = mkBtn('删除', '', function () {
          const confirmBtn = mkBtn('确认删除', 'confirming', function () {
            confirmBtn.disabled = true;   // 防连点：重复 DELETE
            deletePlugin(p.name);
          });
          const cancelBtn = mkBtn('取消', '', function () {
            acts.removeChild(confirmBtn);
            acts.removeChild(cancelBtn);
            acts.appendChild(delBtn);
          });
          acts.replaceChild(confirmBtn, delBtn);
          acts.appendChild(cancelBtn);
        });
        acts.appendChild(delBtn);
        row.appendChild(main); row.appendChild(badge); row.appendChild(acts);
        box.appendChild(row);
      });
    }).catch(function () {
      box.innerHTML = '<div class="mi-empty">插件列表加载失败，请确认服务正在运行</div>';
    });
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
        renderMcpList();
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
    mmRail.innerHTML = '';
    mmRounds = [];
    const rounds = mmCollectRounds();
    if (!rounds.length) { mmRail.style.display = 'none'; return; }
    mmRail.style.display = '';

    // 紧凑排列：所有横条以轨道垂直中点为基准、均匀间距堆在一起（不按滚动
    // 位置分散），从中心向上/向下扩展；点击仍跳到对应问题。
    const railH = mmRail.clientHeight || 1;
    const n = rounds.length;
    const step = 10; // 条间垂直间距
    const blockH = n * step;
    const top0 = Math.max(0, (railH - blockH) / 2); // 整组上下居中
    rounds.forEach(function (r, i) {
      const bar = document.createElement('div');
      bar.className = 'mm-bar';
      bar.style.top = (top0 + i * step) + 'px';

      // 预览卡：悬停/按住时右侧展开
      const card = document.createElement('div');
      card.className = 'mm-card';
      const q = document.createElement('div');
      q.className = 'mm-q';
      q.textContent = (r.userEl.textContent || '（无文字）').slice(0, 120);
      const a = document.createElement('div');
      a.className = 'mm-a';
      const lines = r.replyText.split('\n').filter(Boolean).slice(0, 3);
      a.textContent = lines.join('\n') + (lines.length ? '\n…' : '');
      if (!lines.length) a.textContent = '（AI 暂未回复）';
      card.appendChild(q);
      card.appendChild(a);
      bar.appendChild(card);

      // 交互：桌面 hover、触屏按住 → 拉长 + 显示预览卡；点击 → 平滑滚动
      bar.addEventListener('pointerenter', function () { bar.classList.add('open'); });
      bar.addEventListener('pointerleave', function () { bar.classList.remove('open'); });
      bar.addEventListener('pointerdown', function (e) {
        bar.classList.add('open'); // 安卓按住
        bar.setPointerCapture(e.pointerId);
        function up() {
          bar.classList.remove('open');
          bar.removeEventListener('pointerup', up);
          bar.removeEventListener('pointercancel', up);
        }
        bar.addEventListener('pointerup', up);
        bar.addEventListener('pointercancel', up);
      });
      bar.addEventListener('click', function (e) {
        e.stopPropagation();
        mmScrollTo(r.userEl);
      });
      mmRail.appendChild(bar);
      mmRounds.push({ el: bar, userEl: r.userEl });
    });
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
        const prev = lastSeqBySession.get(ev.session_id) || 0;
        if (ev.event_seq > prev) lastSeqBySession.set(ev.session_id, ev.event_seq);
      }
      switch (ev.type) {
        case 'ready':
          runningSessions.clear();
          (ev.running_sessions || []).forEach(function (rid) { if (rid) runningSessions.add(rid); });
          for (const id of streams.keys()) {
            if (!runningSessions.has(id)) streams.delete(id);
          }
          syncSendBtn();
          syncRunBadges();
          renderSessions(ev.sessions || []);
          expireApprovals();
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
          if (ev.session_id) { runningSessions.add(ev.session_id); }
          else if (sessionID) { runningSessions.add(sessionID); }
          taskStatuses.delete(ev.session_id || sessionID);
          syncRunBadges();
          // ⚠️ 下面开始的一切都只属于**当前视图**，别的会话的 busy 一行都不许碰。
          //
          // 原来这里没有任何归属判定，一次做 15 件事（清流式片段 / lastReply /
          // optimisticBubble、resetSubagentCards、expireApprovals、finishToolRows、
          // showThinking…）。同项目两个会话并发时，B 的 busy 到达会把 A 正在流的
          // 内容清掉并盖上「正在思考」—— 两屏内容互相覆盖（2026-09 反馈）。
          if (!frameIsMine(ev)) break;
          sending = false;
          const bs = streamOf(ev.session_id); bs.reason = ''; bs.text = '';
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
          appendText(ev.text || '');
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
          addInfo(ev.text || '当前工作区与该会话不一致，继续发消息会读到当前项目的文件');
          break;
        }
        case 'idle': {
          // ⚠️ 顺序要紧：运行态**无条件**摘除，DOM 收尾才受归属判定管。
          //
          // 原来是一句 `if (ev.session_id !== sessionID) break;` 把两者一起挡掉，
          // 于是别的会话跑完后 running 永远清不掉 —— 单槽被一个已结束的会话占住，
          // 侧栏转圈与发送键形态从此失真。
          if (ev.session_id) { runningSessions.delete(ev.session_id); }
          else { runningSessions.clear(); }
          if (ev.session_id) { streams.delete(ev.session_id); }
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

  function setWorkspace(path) {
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
      body: JSON.stringify({ path: path })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        return { ok: r.ok, error: (d && d.error) || '' };
      });
    }).then(function (res) {
      // 新建的空工作区会话选中工作区后，把该会话归属到新工作区
      // （否则它会一直留在「未选择工作区」分组，名字不更新）。
      // ⚠️ 只在**切换成功**时做：失败时这个路径是坏的，写进会话键又是一次损坏。
      if (res.ok && path && sessionID) {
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
      picker.innerHTML =
        '<div class="picker-modal">' +
        '<div class="picker-head"><span id="picker-path"></span></div>' +
        '<div id="picker-list" class="picker-list"></div>' +
        '<div class="picker-actions">' +
        '<button type="button" id="picker-cancel">取消</button>' +
        '<button type="button" id="picker-ok" class="primary">选择当前目录</button>' +
        '</div></div>';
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
    list.innerHTML = '<div class="picker-empty">读取中…</div>';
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
          list.innerHTML = '<div class="picker-empty">' + (data.error || '浏览失败') + '</div>';
          return;
        }
        // read_error：目录存在但读不出内容（安卓未授权时的 /storage/emulated/0、
        // Linux 上无权限的目录）。**不能**渲染成「无子目录」—— 两者在界面上
        // 一模一样，用户会以为目录本来就是空的，于是反复点、反复看到空列表，
        // 完全不知道缺的是 termux-setup-storage（安卓 2026-10 反馈：弹出来一个空挂载）。
        if (data.read_error) {
          list.innerHTML = '<div class="picker-empty picker-warn">' + data.read_error + '</div>';
          picker.dataset.current = data.path || '';
          picker.querySelector('#picker-path').textContent = data.path || '';
          // 读不出内容时「选择当前目录」在 dir 模式下仍有意义（用户要的往往正是
          // 这个目录本身）；file 模式选不了任何东西，按钮保持置灰。
          okBtn.disabled = pickerMode === 'file';
          return;
        }
        picker.dataset.current = data.path || '';
        picker.querySelector('#picker-path').textContent = data.path || '';
        list.innerHTML = '';
        const items = data.items || [];
        // 「.. 返回上一级」置顶。
        //
        // 为什么由服务端给 parent 而不是前端切字符串：根目录（/ 与 C:\）、
        // UNC 前缀、结尾分隔符这些规则各平台不同，前端自己拼会在 Termux /
        // Windows 上错位。parent 为空串表示已在根上，此时不显示这一行。
        //
        // 少了它的话，选择器只能一路往下钻 —— 起点在 ~/storage/shared 之类的
        // 深层目录时，想回到 ~ 或 / 就只能关掉重开（2026-09-27 反馈）。
        const parent = data.parent || '';
        if (parent && parent !== (data.path || '')) {
          const up = document.createElement('div');
          up.className = 'picker-item picker-up';
          up.textContent = '📂 .. 返回上一级';
          up.title = parent;
          up.addEventListener('click', function () { fetchTreeInto(picker, parent); });
          list.appendChild(up);
        }
        items.filter(function (it) { return it.is_dir; }).forEach(function (it) {
          const d = document.createElement('div');
          d.className = 'picker-item';
          d.textContent = '📁 ' + it.name;
          d.addEventListener('click', function () { fetchTreeInto(picker, it.path); });
          list.appendChild(d);
        });
        if (pickerMode === 'file') {
          const files = items.filter(function (it) {
            if (it.is_dir) return false;
            return !pickerFileFilter || /\.(png|jpe?g|webp|gif|bmp)$/i.test(it.name || it.path || '');
          });
          files.forEach(function (it) {
            const d = document.createElement('div');
            d.className = 'picker-item';
            d.textContent = '📄 ' + it.name;
            d.title = it.path;
            d.addEventListener('click', function () {
              pickerSel = it.path;
              list.querySelectorAll('.picker-item.sel').forEach(function (x) { x.classList.remove('sel'); });
              d.classList.add('sel');
              okBtn.disabled = false;
            });
            list.appendChild(d);
          });
        }
        // 空态提示要**排除「.. 返回上一级」**：它不是目录内容。
        // 否则一个空目录会因为多了这一行而不再显示「无子目录」，
        // 用户会以为列表漏了东西。
        const real = list.querySelectorAll('.picker-item:not(.picker-up)');
        if (!real.length) {
          list.insertAdjacentHTML('beforeend',
            '<div class="picker-empty">' +
            (pickerMode === 'file' ? (pickerFileFilter === 'image' ? '此目录没有图片文件' : '此目录为空') : '无子目录') + '</div>');
        }
      })
      .catch(function (err) {
        if (picker.dataset.seq !== String(seq)) return;
        list.innerHTML = '<div class="picker-empty picker-warn">读取失败：' +
          ((err && err.message) || '无法连接服务') + '</div>';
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
  const sendBtn = $('#send-btn');
  const input = $('#input');
  const stopBtn = $('#wb-stop');
  const steerLabel = $('#wb-steer-label');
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
    sendBtn.classList.toggle('running', stop && !desktop);
    sendBtn.classList.toggle('dim', dim || (desktop && stop));
    sendBtn.disabled = desktop && !hasText;
    stopBtn.hidden = !desktop || !viewRunning();
    steerLabel.hidden = !desktop || !viewRunning();
    let tip;
    if (stop && !desktop) {
      tip = '点击打断';
    } else if (viewRunning()) {
      tip = '发送（转向：任务继续跑，把这句话插进去）';
    } else {
      tip = '发送' + (hasText ? (anyRunning() ? '（另一个会话在跑，这是新消息）' : '') : '（还没有内容）');
    }
    sendBtn.title = tip;
    sendBtn.setAttribute('aria-label', tip);
  }

  // 输入框写值的唯一出口：内容、@提及高亮、发送按钮三态一起更新。
  // 三件事分散到各调用点各写一遍时，漏一处就是「打完字按钮还停在打断态」。
  function setInputValue(v) {
    input.value = v;
    syncInputMirror();
    syncSendBtn();
  }

  // ---------- 编辑重发 ----------
  // 进入编辑态：把该条用户消息的文字放回输入框，上方露出「发送 / 取消」。
  // 发送时走 edit_user_message（而非普通 user_message），服务端会截断到那条消息、
  // 回退压缩态并（默认）回滚其后的文件改动，然后重跑 —— 新回复覆盖下方旧内容。
  const editBar = $('#edit-bar');
  let editing = null; // { back:number, original:string } —— 非 null 即处于编辑态

  function isEditing() { return !!editing; }

  function startEditMessage(text, back) {
    if (anyRunning()) { addInfo('正在处理中，请稍后再试'); return; }
    if (!wsReady) { addError('未连接到服务，请稍候重试'); return; }
    if (editing) exitEditMode(false); // 已在编辑另一条：先复位再切过去
    editing = { back: back, original: text };
    setInputValue(text);
    if (editBar) editBar.classList.remove('hidden');
    input.focus();
    // 光标放到末尾，方便直接在原话上修改
    try { input.setSelectionRange(text.length, text.length); } catch (_) {}
  }

  // 退出编辑态。restore=true 时把输入框恢复成进入编辑前的样子（取消按钮用）。
  function exitEditMode(restore) {
    if (!editing) return;
    if (restore) setInputValue('');
    editing = null;
    if (editBar) editBar.classList.add('hidden');
  }

  // 编辑态下点「发送」：校验后走 edit_user_message。
  function submitEdit() {
    if (!editing) return;
    const text = String(input.value).trim();
    if (!text) { addError('编辑后的内容不能为空'); return; }
    if (anyRunning()) { addInfo('正在处理中，请稍后再试'); return; }
    if (!wsReady) { addError('未连接到服务，请稍候重试'); return; }

    const back = editing.back;
    const snap = composerSnapshot();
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
    currentTextEl = null; textBuffer = '';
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
    currentTextEl = null; textBuffer = '';
    reasonEl = null; reasonBuffer = ''; reasonPinned = false;
    resumeRingEl = null;
    lastReply = '';
    scrollBottom();
  }

  if (editBar) {
    const sendEditBtn = editBar.querySelector('#edit-send');
    const cancelEditBtn = editBar.querySelector('#edit-cancel');
    if (sendEditBtn) sendEditBtn.addEventListener('click', submitEdit);
    if (cancelEditBtn) cancelEditBtn.addEventListener('click', function () { exitEditMode(true); });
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
    currentTextEl = null; textBuffer = '';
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
    // 所有指向「已被 innerHTML='' 销毁的节点」的引用必须一起作废
    currentTextEl = null; textBuffer = '';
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
    inputMirror.innerHTML = '';
    // 原样渲染（不把路径缩成文件名）：这里就是用户正在编辑的文字
    renderUserText(inputMirror, input.value, { shortenPath: false });
    // 末尾补零宽字符：value 以换行结尾时，保证镜像层也保留那个空行
    inputMirror.appendChild(document.createTextNode('\u200b'));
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
    const tags = document.querySelectorAll('.msg-steer .steer-tag');
    const last = tags[tags.length - 1];
    if (last) last.textContent = '转向 · 已并入上下文，本步起生效';
  }

  // 转向气泡：与普通用户消息同一角色（模型看到的就是用户插话），
  // 但标注「转向」并说明何时生效，避免用户以为任务被打断了。
  //
  // merged=true 用于**历史回放**：回放出来的插话必然已经并入过上下文
  //（它就在历史里），再写「下一步生效」是错的。
  function addSteer(text, merged) {
    const row = document.createElement('div');
    row.className = 'msg-user msg-steer';
    const b = document.createElement('div');
    b.className = 'bubble';
    b.dataset.rawText = text;
    const tag = document.createElement('span');
    tag.className = 'steer-tag';
    tag.textContent = merged
      ? '转向 · 已并入上下文，本步起生效'
      : '转向 · 下一步生效，不打断当前任务';
    b.appendChild(tag);
    const body = document.createElement('div');
    renderUserText(body, text);
    b.appendChild(body);
    row.appendChild(b);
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
      const hint = document.createElement('div');
      hint.className = 'at-empty';
      hint.textContent = '当前没有可引用的技能、文件或任务。';
      atPop.appendChild(hint);
      atAnchor().appendChild(atPop);
      return;
    }
    atItems = [];
    atIdx = 0;
    if (atPop) atPop.remove();
    atPop = document.createElement('div');
    atPop.className = 'at-skill-pop';
    const title = document.createElement('div');
    title.className = 'at-title';
    title.textContent = '引用项目内容（↑↓ 选择，Enter 确认）';
    atPop.appendChild(title);
    function addGroup(text) {
      const g = document.createElement('div');
      g.className = 'at-group';
      g.textContent = text;
      atPop.appendChild(g);
    }
    // 一条可选行；dataset.idx 指向 atItems 下标，供点击与高亮对齐（分组标题不参与选择）
    function addRow(display, desc, note, meta) {
      const b = document.createElement('button');
      b.type = 'button';
      const idx = atItems.length;
      const item = { name: display || '' };
      // 插入 @ 提及用的 token：内置插件用 id（@plan），技能用 slug（@codeforge-build）
      if (meta) {
        item.type = meta.type;
        item.sessionID = meta.sessionID;
        if (meta.kind === 'builtin') { item.builtin = true; item.id = meta.id; }
        else { item.token = meta.token || display || ''; }
      }
      atItems.push(item);
      b.dataset.idx = String(idx);
      b.textContent = display;
      if (desc) {
        const d = document.createElement('span');
        d.className = 'sk-desc-inline';
        d.textContent = desc;
        b.appendChild(d);
      }
      if (meta && meta.note) {
        const t = document.createElement('span');
        t.className = 'at-tools';
        t.textContent = meta.note;
        b.appendChild(t);
      }
      if (meta && meta.disabled) b.classList.add('at-disabled');
      b.addEventListener('click', function () { pickAtItem(idx); });
      atPop.appendChild(b);
    }
    if (canBrowse) {
      addGroup('文件');
      addRow('选择项目文件', '', { type: 'file', note: '浏览目录' });
    }
    if (skills.length) {
      addGroup('技能');
      skills.forEach(function (sk) {
        addRow(sk.display_name, sk.description, { kind: 'skill', token: sk.name, display: sk.display_name });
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
    atAnchor().appendChild(atPop);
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
    if (input.value === '/' && input.selectionStart === 1) workbench?.openPalette(true);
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
      moreSkillsPop.innerHTML = '';
      if (!skills.length && !builtins.length) {
        const e = document.createElement('div');
        e.className = 'more-sub-empty';
        e.textContent = '还没有已加载的技能或内置插件';
        moreSkillsPop.appendChild(e);
        return;
      }
      skills.forEach(function (sk) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pop-opt more-sub-item';
        b.textContent = sk.display_name || sk.name; // 显示名优先，缺省回退 slug
        if (sk.description) {
          const s = document.createElement('span');
          s.className = 'sk-desc-inline';
          s.textContent = sk.description;
          b.appendChild(s);
        }
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          setMoreOpen(false);
          const reqArgs = Array.isArray(sk.args)
            ? sk.args.filter(function (a) { return a && a.required && a.name; }).map(function (a) { return a.name + '='; })
            : [];
          if (reqArgs.length) insertIntoInput('@' + sk.name + ' ' + reqArgs.join(' '));
          else insertIntoInput('@' + sk.name); // 插入用 slug，确保后端命中
        });
        moreSkillsPop.appendChild(b);
      });
      builtins.forEach(function (bp) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pop-opt more-sub-item';
        b.textContent = bp.name;
        if (bp.desc) {
          const s = document.createElement('span');
          s.className = 'sk-desc-inline';
          s.textContent = bp.desc;
          b.appendChild(s);
        }
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          setMoreOpen(false);
          insertIntoInput(bp.at);
        });
        moreSkillsPop.appendChild(b);
      });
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

  function refreshSkinSeg() {
    document.querySelectorAll('#skin-seg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.skin === skin);
    });
  }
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
    refreshSkinSeg();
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
    if (['settings-overlay', 'newproj-overlay', 'termux-overlay', 'picker-overlay']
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
  // 左侧分类导航（nav-back / nav-models 无 data-page，各自单独绑定）
  settingsOverlay.querySelectorAll('.nav-item[data-page]').forEach(function (item) {
    item.addEventListener('click', function () {
      settingsOverlay.querySelectorAll('.nav-item').forEach(function (n) { n.classList.remove('active'); });
      item.classList.add('active');
      settingsOverlay.querySelectorAll('.settings-page').forEach(function (p) {
        p.classList.toggle('active', p.id === 'page-' + item.dataset.page);
      });
    });
  });
  // 皮肤分段选择：点击即时生效
  document.querySelectorAll('#skin-seg button').forEach(function (b) {
    b.addEventListener('click', function () {
      if (b.dataset.skin === skin) return;
      skin = b.dataset.skin;
      localStorage.setItem('cf_skin', skin);
      refreshSkinSeg();
      buildSlider();      // 用新皮肤重建滑条
      renderModelPop();
    });
  });

  // ---------- 液态玻璃（设置→外观开关；localStorage 记忆，默认关闭） ----------
  function applyLiquidGlass(on) {
    document.body.classList.toggle('liquid-glass', !!on);
    const el = document.getElementById('opt-liquid-glass');
    if (el) el.checked = !!on;
  }
  (function initLiquidGlass() {
    const el = document.getElementById('opt-liquid-glass');
    if (!el) return;
    applyLiquidGlass(localStorage.getItem('cf_liquid_glass') === '1'); // 默认关闭
    el.addEventListener('change', function () {
      localStorage.setItem('cf_liquid_glass', el.checked ? '1' : '0');
      applyLiquidGlass(el.checked);
    });
  })();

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

  const themeNames = { light: '浅色', dark: '深色', system: '跟随系统' };
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  let workbenchTheme = localStorage.getItem('cf_workbench_theme') || 'system';
  if (!Object.hasOwn(themeNames, workbenchTheme)) workbenchTheme = 'system';

  function setWorkbenchTheme(theme) {
    workbenchTheme = theme;
    localStorage.setItem('cf_workbench_theme', theme);
    document.querySelectorAll('#wb-theme-options [data-theme]').forEach(function (btn) {
      const active = btn.dataset.theme === theme;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    $('#wb-theme').title = '切换外观 · 当前' + themeNames[theme];
    syncBgTheme();
  }

  function cycleWorkbenchTheme() {
    const themes = Object.keys(themeNames);
    setWorkbenchTheme(themes[(themes.indexOf(workbenchTheme) + 1) % themes.length]);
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
    const box = document.getElementById('mem-items');
    box.innerHTML = '';
    if (!items || !items.length) {
      box.innerHTML = '<div class="mem-empty">还没有记忆。对话中让 AI「记住…」，或用上方输入框手动添加。</div>';
      return;
    }
    items.forEach(function (m) {
      const row = document.createElement('div');
      row.className = 'mem-item';
      const text = document.createElement('span');
      text.className = 'mem-text';
      text.textContent = m.content;
      const time = document.createElement('span');
      time.className = 'mem-time';
      time.textContent = new Date(m.updated_at || m.created_at).toLocaleDateString();
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'label-btn'; edit.textContent = '✎'; edit.title = '编辑';
      edit.addEventListener('click', function () {
        const v = prompt('编辑记忆：', m.content);
        if (v == null || !v.trim() || v.trim() === m.content) return;
        fetch('/api/memory', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: m.id, content: v.trim() })
        }).then(function (r) { return r.json(); }).then(function (d) { if (d.ok) renderMemories(d.items); });
      });
      // 删除记忆也走**原位**二次确认，不再用浏览器 confirm() 弹窗 ——
      // 会话、项目、模型、供应商、MCP 都已经统一成「按钮原位变「确认删除」+ 取消」，
      // 只有这里还弹窗，同一套操作两种交互（2026-09 审计发现）。
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'label-btn'; del.textContent = '✕'; del.title = '删除';
      del.addEventListener('click', function () {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'label-btn confirming';
        confirmBtn.textContent = '确认删除';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button'; cancelBtn.className = 'label-btn';
        cancelBtn.textContent = '取消';
        function back() {
          row.removeChild(confirmBtn);
          row.removeChild(cancelBtn);
          row.appendChild(del);
        }
        confirmBtn.addEventListener('click', function () {
          confirmBtn.disabled = true;   // 防连点
          fetch('/api/memory?id=' + encodeURIComponent(m.id), { method: 'DELETE' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              if (d && d.ok === false) { addError('删除失败：' + (d.error || '未知错误')); return; }
              loadMemories();
            }).catch(function (e) { addError('删除失败：' + e); });
        });
        cancelBtn.addEventListener('click', back);
        row.replaceChild(confirmBtn, del);
        row.appendChild(cancelBtn);
      });
      row.appendChild(text); row.appendChild(time); row.appendChild(edit); row.appendChild(del);
      box.appendChild(row);
    });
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
    const box = document.getElementById('skill-items');
    box.innerHTML = '';
    if (!items || !items.length) {
      box.innerHTML = '<div class="mem-empty">当前还没有可用技能。可通过对话创建技能、点击右上角导入 .zip，或在工作区 .codeforge/skills/&lt;名称&gt;/SKILL.md 新增。</div>';
      return;
    }
    items.forEach(function (sk) {
      const row = document.createElement('div');
      row.className = 'skill-item';
      const head = document.createElement('div');
      head.className = 'sk-head';

      const dot = document.createElement('span');
      dot.className = 'sk-dot' + (sk.enabled ? ' on' : '');
      dot.title = sk.enabled ? '已启用' : '已停用';
      head.appendChild(dot);

      const nm = document.createElement('div');
      nm.className = 'sk-name';
      nm.textContent = sk.display_name && sk.display_name !== sk.name
        ? (sk.display_name + '（' + sk.name + '）')
        : sk.name;
      head.appendChild(nm);

      const scope = sk.scope || 'workspace';
      const badge = document.createElement('span');
      badge.className = 'sk-scope ' + scope;
      badge.textContent = skillScopeLabels[scope] || scope;
      head.appendChild(badge);

      const actions = document.createElement('div');
      actions.className = 'sk-actions';

      const writable = scope === 'workspace' || scope === 'global';
      if (writable) {
        const sw = document.createElement('label');
        sw.className = 'bp-switch';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!sk.enabled;
        cb.addEventListener('change', function () {
          fetch('/api/skills', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: sk.name, scope: scope, enabled: cb.checked })
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (!d.ok) { cb.checked = !cb.checked; showBanner('切换技能状态失败：' + (d.error || '未知错误'), 'error'); }
            else { dot.classList.toggle('on', cb.checked); }
          }).catch(function () { cb.checked = !cb.checked; });
        });
        const trk = document.createElement('span');
        trk.className = 'track';
        sw.appendChild(cb); sw.appendChild(trk);
        actions.appendChild(sw);
      }

      const expBtn = document.createElement('a');
      expBtn.className = 'sk-btn';
      expBtn.href = '/api/skills/export?name=' + encodeURIComponent(sk.name);
      expBtn.download = sk.name + '.zip';
      expBtn.textContent = '导出';
      actions.appendChild(expBtn);

      if (writable) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sk-btn danger';
        delBtn.textContent = '删除';
        let armed = false;
        delBtn.addEventListener('click', function () {
          if (!armed) {
            armed = true;
            delBtn.textContent = '确认删除?';
            setTimeout(function () { armed = false; delBtn.textContent = '删除'; }, 3000);
            return;
          }
          fetch('/api/skills?name=' + encodeURIComponent(sk.name) + '&scope=' + encodeURIComponent(scope), {
            method: 'DELETE'
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (d.ok) loadSkillsPage();
            else showBanner('删除技能失败：' + (d.error || '未知错误'), 'error');
          });
        });
        actions.appendChild(delBtn);
      }

      head.appendChild(actions);
      row.appendChild(head);

      if (sk.description) {
        const d = document.createElement('div');
        d.className = 'sk-desc';
        d.textContent = sk.description;
        row.appendChild(d);
      }
      if (sk.triggers && sk.triggers.length) {
        const tg = document.createElement('div');
        tg.className = 'sk-triggers';
        tg.textContent = '触发词：' + sk.triggers.join('、');
        row.appendChild(tg);
      }
      const metaParts = [];
      if (sk.args && sk.args.length) {
        metaParts.push('参数：' + sk.args.map(function (a) { return a.name + (a.required ? '*' : ''); }).join(', '));
      }
      if (sk.resources && sk.resources.length) {
        metaParts.push('附属文档：' + sk.resources.length + ' 份');
      }
      if (sk.model_hint) {
        metaParts.push('建议模型：' + sk.model_hint);
      }
      if (metaParts.length) {
        const mt = document.createElement('div');
        mt.className = 'sk-meta';
        mt.textContent = metaParts.join(' · ');
        row.appendChild(mt);
      }
      if (sk.path) {
        const p = document.createElement('div');
        p.className = 'sk-path';
        p.textContent = sk.path;
        row.appendChild(p);
      }
      box.appendChild(row);
    });
  }
  function loadSkillsPage() {
    fetch('/api/skills').then(function (r) { return r.json(); })
      .then(function (d) { renderSkills(d.items || []); });
  }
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
      fetch('/api/skills/import?scope=' + encodeURIComponent(scope), { method: 'POST', body: fd })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.ok) {
            showBanner('已导入技能「' + d.name + '」', 'info');
            loadSkillsPage();
          } else {
            showBanner('导入技能失败：' + (d.error || '未知错误'), 'error');
          }
        }).catch(function (e) { showBanner('导入技能失败：' + e, 'error'); });
    });
  }
  settingsOverlay.querySelectorAll('.nav-item[data-page="skills"]').forEach(function (n) {
    n.addEventListener('click', loadSkillsPage);
  });

  // ---------- 常规页：模型用量统计（/api/cost）与系统运行自检（/api/doctor） ----------
  function loadCostPanel() {
    const box = document.getElementById('cost-summary');
    if (!box) return;
    box.innerHTML = '<div class="cost-empty">统计加载中…</div>';
    const qs = sessionID ? ('?session_id=' + encodeURIComponent(sessionID)) : '';
    fetch('/api/cost' + qs).then(function (r) { return r.json(); }).then(function (d) {
      box.innerHTML = '';
      const models = (d.global && d.global.models) || [];
      if (!models.length) {
        box.innerHTML = '<div class="cost-empty">暂无持久化模型用量记录（完成一轮对话后自动记录）</div>';
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'cost-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'cost-table';
      tbl.innerHTML = '<thead><tr><th>模型</th><th>请求</th><th>输入</th><th>缓存命中</th><th>输出</th><th>命中率</th></tr></thead><tbody></tbody>';
      const tbody = tbl.querySelector('tbody');
      models.forEach(function (m) {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td>' + escapeHtml(m.model_id || '-') + '</td>' +
          '<td>' + Number(m.requests || 0) + '</td>' +
          '<td>' + fmtTokens(m.input_tokens) + '</td>' +
          '<td>' + fmtTokens(m.cached_tokens) + '</td>' +
          '<td>' + fmtTokens(m.output_tokens) + '</td>' +
          '<td>' + Number(m.cache_hit_percent || 0).toFixed(1) + '%</td>';
        tbody.appendChild(tr);
      });
      wrap.appendChild(tbl);
      box.appendChild(wrap);
    }).catch(function () {
      box.innerHTML = '<div class="cost-empty">用量统计加载失败</div>';
    });
  }

  function runDoctorCheck() {
    const box = document.getElementById('doctor-items');
    if (!box) return;
    box.innerHTML = '<div class="cost-empty">正在执行系统自检…</div>';
    fetch('/api/doctor').then(function (r) { return r.json(); }).then(function (d) {
      box.innerHTML = '';
      const checks = d.checks || [];
      checks.forEach(function (c) {
        const row = document.createElement('div');
        row.className = 'diag-item';
        const dot = document.createElement('span');
        dot.className = 'diag-dot ' + (c.status || 'ok');
        const nm = document.createElement('span');
        nm.className = 'diag-name';
        nm.textContent = c.name;
        const det = document.createElement('span');
        det.className = 'diag-detail';
        det.textContent = c.detail || '';
        row.appendChild(dot); row.appendChild(nm); row.appendChild(det);
        box.appendChild(row);
      });
    }).catch(function () {
      box.innerHTML = '<div class="cost-empty">自检请求失败，请确认服务正在运行</div>';
    });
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
  function renderBuiltinPlugins() {
    const box = document.getElementById('builtin-items');
    if (!box) return;
    box.innerHTML = '<div class="mi-empty">加载中…</div>';
    fetch('/api/builtin-plugins').then(function (r) { return r.json(); }).then(function (d) {
      const items = d.items || [];
      box.innerHTML = '';
      if (!items.length) {
        box.innerHTML = '<div class="mi-empty">没有可用的内置插件</div>';
        return;
      }
      items.forEach(function (p) {
        const row = document.createElement('div');
        row.className = 'bp-item';
        const main = document.createElement('div');
        main.className = 'bp-main';
        const nm = document.createElement('div');
        nm.className = 'bp-name';
        nm.textContent = p.name;
        const purpose = document.createElement('div');
        purpose.className = 'bp-purpose';
        purpose.textContent = p.purpose || '';
        main.appendChild(nm);
        if (p.purpose) main.appendChild(purpose);
        if (p.when_to_use) {
          const when = document.createElement('div');
          when.className = 'bp-when';
          when.textContent = '调用时机：' + p.when_to_use;
          main.appendChild(when);
        }
        if (p.activation || (p.triggers && p.triggers.length)) {
          const tags = document.createElement('div');
          tags.className = 'bp-tags';
          const actLabels = { always: '常驻', trigger_once: '按次触发', session_engaged: '多轮会话态' };
          if (p.activation) {
            const t = document.createElement('span');
            t.className = 'bp-tag';
            t.textContent = actLabels[p.activation] || p.activation;
            tags.appendChild(t);
          }
          (p.triggers || []).forEach(function (tr) {
            const t = document.createElement('span');
            t.className = 'bp-tag';
            t.textContent = tr;
            tags.appendChild(t);
          });
          main.appendChild(tags);
        }
        // 滑块开关
        const sw = document.createElement('label');
        sw.className = 'bp-switch';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!p.enabled;
        cb.addEventListener('change', function () {
          fetch('/api/builtin-plugins', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: p.id, enabled: cb.checked })
          }).then(function (r) { return r.json(); }).then(function (d2) {
            if (!d2.ok) {
              cb.checked = !cb.checked; // 失败回弹
              addError('切换插件失败：' + (d2.error || '未知错误'));
            }
          }).catch(function () {
            cb.checked = !cb.checked;
          });
        });
        const track = document.createElement('span');
        track.className = 'track';
        track.title = (p.enabled ? '已启用' : '已停用');
        sw.appendChild(cb);
        sw.appendChild(track);
        row.appendChild(main);
        row.appendChild(sw);
        // 内置插件内核 v2 动态设置表单（按 settings_schema 通用渲染 bool/int/enum/model_picker/string/string_list），
        // 无 schema 时自动兼容旧 setting 单数值描述符。
        if (Array.isArray(p.settings_schema) && p.settings_schema.length) {
          const schemaBox = document.createElement('div');
          schemaBox.className = 'bp-schema-list';
          const curSettings = p.settings || {};
          p.settings_schema.forEach(function (f) {
            const fld = document.createElement('div');
            fld.className = 'bp-field';
            const lab = document.createElement('span');
            lab.className = 'bp-field-label';
            lab.textContent = f.label || f.key;
            fld.appendChild(lab);
            const curVal = curSettings[f.key] !== undefined ? curSettings[f.key] : f.default;
            const patchSetting = function (nextVal, onFail) {
              const patch = {};
              patch[f.key] = nextVal;
              fetch('/api/builtin-plugins', {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: p.id, settings: patch })
              }).then(function (r) { return r.json(); }).then(function (d2) {
                if (d2.ok) { curSettings[f.key] = nextVal; }
                else { if (onFail) onFail(); showBanner('保存插件设置失败：' + (d2.error || '未知原因'), 'error'); }
              }).catch(function () { if (onFail) onFail(); });
            };
            if (f.type === 'bool') {
              const c = document.createElement('input');
              c.type = 'checkbox';
              c.checked = !!curVal;
              c.addEventListener('change', function () {
                const prev = !c.checked;
                patchSetting(c.checked, function () { c.checked = prev; });
              });
              fld.appendChild(c);
            } else if (f.type === 'int') {
              const num = document.createElement('input');
              num.type = 'number';
              if (typeof f.min === 'number') num.min = String(f.min);
              if (typeof f.max === 'number') num.max = String(f.max);
              num.step = '1';
              num.value = String(curVal != null ? curVal : 0);
              num.addEventListener('change', function () {
                const prev = curSettings[f.key] !== undefined ? curSettings[f.key] : f.default;
                let v = parseInt(num.value, 10);
                if (isNaN(v)) { num.value = String(prev); return; }
                if (typeof f.min === 'number') v = Math.max(f.min, v);
                if (typeof f.max === 'number') v = Math.min(f.max, v);
                num.value = String(v);
                patchSetting(v, function () { num.value = String(prev); });
              });
              fld.appendChild(num);
              if (f.unit) {
                const u = document.createElement('span');
                u.className = 'bp-setting-unit';
                u.textContent = f.unit;
                fld.appendChild(u);
              }
            } else if (f.type === 'enum' || f.type === 'model_picker') {
              const sel = document.createElement('select');
              if (f.type === 'model_picker') {
                const opt0 = document.createElement('option');
                opt0.value = ''; opt0.textContent = '跟随默认模型';
                sel.appendChild(opt0);
                (modelChoices || []).forEach(function (m) {
                  const o = document.createElement('option');
                  o.value = m.id; o.textContent = m.name || m.id;
                  sel.appendChild(o);
                });
              } else {
                (f.options || []).forEach(function (op) {
                  const o = document.createElement('option');
                  o.value = op; o.textContent = op;
                  sel.appendChild(o);
                });
              }
              sel.value = curVal != null ? String(curVal) : '';
              sel.addEventListener('change', function () {
                const prev = curSettings[f.key] !== undefined ? curSettings[f.key] : (f.default || '');
                patchSetting(sel.value, function () { sel.value = String(prev); });
              });
              fld.appendChild(sel);
            } else {
              const inp = document.createElement('input');
              inp.type = 'text';
              inp.value = Array.isArray(curVal) ? curVal.join(', ') : (curVal != null ? String(curVal) : '');
              inp.addEventListener('change', function () {
                const prev = curSettings[f.key] !== undefined ? curSettings[f.key] : f.default;
                const val = f.type === 'string_list'
                  ? inp.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean)
                  : inp.value.trim();
                patchSetting(val, function () { inp.value = Array.isArray(prev) ? prev.join(', ') : String(prev || ''); });
              });
              fld.appendChild(inp);
            }
            if (f.description) {
              const desc = document.createElement('span');
              desc.className = 'bp-field-desc';
              desc.textContent = f.description;
              fld.appendChild(desc);
            }
            schemaBox.appendChild(fld);
          });
          row.appendChild(schemaBox);
        } else if (p.setting && typeof p.setting.min === 'number') {
          const st = p.setting;
          const wrap = document.createElement('div');
          wrap.className = 'bp-setting';
          const lab = document.createElement('span');
          lab.textContent = st.label || '参数';
          const num = document.createElement('input');
          num.type = 'number';
          num.min = String(st.min);
          num.max = String(st.max);
          num.step = '1';
          num.value = String(st.value);
          if (st.unit) num.title = '单位：' + st.unit;
          const save = function () {
            let v = parseInt(num.value, 10);
            if (isNaN(v)) { num.value = String(st.value); return; }
            v = Math.max(st.min, Math.min(st.max, v));
            num.value = String(v);
            if (v === st.value) return;
            fetch('/api/builtin-plugins', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: p.id, value: v })
            }).then(function (r) { return r.json(); }).then(function (d2) {
              if (d2.ok) { st.value = v; num.value = String(v); }
              else { num.value = String(st.value); addError('保存失败：' + (d2.error || '未知原因')); }
            }).catch(function () { num.value = String(st.value); });
          };
          num.addEventListener('change', save);
          wrap.appendChild(lab);
          wrap.appendChild(num);
          if (st.unit) {
            const u = document.createElement('span');
            u.className = 'bp-setting-unit';
            u.textContent = st.unit;
            wrap.appendChild(u);
          }
          row.appendChild(wrap);
        }
        box.appendChild(row);
      });
    }).catch(function () {
      box.innerHTML = '<div class="mi-empty">插件列表加载失败，请确认服务正在运行</div>';
    });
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
    const row = document.createElement('div');
    row.className = 'arch-item';
    const main = document.createElement('div');
    main.className = 'arch-main';
    const t = document.createElement('div');
    t.className = 'arch-title';
    t.textContent = s.title || '未命名会话';
    const meta = document.createElement('div');
    meta.className = 'arch-meta';
    meta.textContent = (s.message_count || 0) + ' 条消息'; // 项目名在组头上，这里不重复
    main.appendChild(t);
    main.appendChild(meta);
    const days = document.createElement('span');
    days.className = 'arch-days';
    days.textContent = fmtArchDays(s.archived_at);
    // 三点：恢复 / 永久删除（内联菜单，无浏览器弹窗）
    const dots = document.createElement('button');
    dots.type = 'button';
    dots.className = 'dots-btn';
    dots.textContent = '⋯';
    dots.title = '操作';
    dots.addEventListener('click', function (e) {
      e.stopPropagation();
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
    });
    row.appendChild(main);
    row.appendChild(days);
    row.appendChild(dots);
    return row;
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
    box.innerHTML = '';
    if (!items || !items.length) {
      box.innerHTML = '<div class="arch-empty">没有已归档的会话。</div>';
      return;
    }
    const groups = new Map();
    items.forEach(function (s) {
      const k = s.workspace || '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    });
    groups.forEach(function (list, ws) {
      const group = document.createElement('div');
      group.className = 'arch-group';
      const head = document.createElement('div');
      head.className = 'arch-group-head';
      const nameEl = document.createElement('span');
      nameEl.className = 'arch-group-name';
      nameEl.textContent = wsDisplayName(ws, list[0] && list[0].workspace_name);
      nameEl.title = ws || '新项目';
      const countEl = document.createElement('span');
      countEl.className = 'arch-group-count';
      countEl.textContent = list.length + ' 条会话';
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'arch-group-restore';
      restore.textContent = '恢复整个项目';
      restore.title = '把该项目下全部已归档会话一次性恢复到侧栏';
      restore.addEventListener('click', function () { restoreWorkspace(ws, list.length); });
      head.appendChild(nameEl);
      head.appendChild(countEl);
      head.appendChild(restore);
      group.appendChild(head);
      list.forEach(function (s) { group.appendChild(archSessionRow(s)); });
      box.appendChild(group);
    });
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
  function field(label, control, wide) {
    var w = el('label', 'f-field' + (wide ? ' wide' : ''));
    w.appendChild(el('span', null, label));
    w.appendChild(control);
    return w;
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
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    return fetch(url, opts).then(function (r) {
      return r.text().then(function (t) {
        var data = {};
        try { data = t ? JSON.parse(t) : {}; } catch (e) { data = { error: t.slice(0, 300) }; }
        return { ok: r.ok, status: r.status, data: data };
      });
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
    var wrap = el('span', 'ctx-pick');
    var num = mkInput('number');
    num.className = 'ctx-num';
    var chips = el('span', 'ctx-chips');
    var btns = [];
    function sync() {
      var v = Number(num.value);
      btns.forEach(function (b) { b.classList.toggle('on', Number(b.dataset.v) === v); });
    }
    presets.forEach(function (v) {
      var b = el('button', 'ctx-chip', fmtCtxSlot(v));
      b.type = 'button';
      b.dataset.v = String(v);
      b.title = fmtCtxSlot(v) + ' = ' + v + ' tokens';
      b.addEventListener('click', function () { num.value = String(v); sync(); });
      btns.push(b);
      chips.appendChild(b);
    });
    num.addEventListener('input', sync);
    num.value = String(Number(current) || fallback);
    sync();
    wrap.appendChild(num);
    wrap.appendChild(chips);
    return {
      node: wrap,
      value: function () { return Number(num.value) || fallback; },
      set: function (v) { num.value = String(Number(v) || fallback); sync(); }
    };
  }

  /* ---------- 多模态三态分段 ---------- */
  function buildCapSeg(which, value) {
    var wrap = el('div', 'key-seg cap');
    var state = value === true ? 'yes' : value === false ? 'no' : 'unset';
    [['unset', '不声明'], ['yes', '支持'], ['no', '不支持']].forEach(function (pair) {
      var b = el('button', null, pair[1]);
      b.type = 'button';
      b.dataset.cap = pair[0];
      if (pair[0] === state) b.classList.add('active');
      b.addEventListener('click', function () {
        state = pair[0];
        $$('button', wrap).forEach(function (x) { x.classList.toggle('active', x.dataset.cap === state); });
      });
      wrap.appendChild(b);
    });
    return {
      node: wrap,
      get: function () {
        if (state === 'yes') return true;
        if (state === 'no') return false;
        return null; // 不声明
      }
    };
  }

  /* ---------- 密钥控件（供应商表单 / 未归属条目） ---------- */
  function buildKeyControl(p) {
    var wrap = el('div', 'key-row');
    var seg = el('div', 'key-seg');
    var envBtn = el('button', 'active', '环境变量');
    var plainBtn = el('button', null, '明文密钥');
    envBtn.type = 'button'; plainBtn.type = 'button';
    seg.appendChild(envBtn); seg.appendChild(plainBtn);
    var envIn = mkInput('text', p ? p.key_name : '', '变量名，如 CODEFORGE_API_KEY');
    var eyeWrap = el('span', 'key-eye-wrap');
    var plainIn = mkInput('password', (p && p.key_plain) ? p.key_plain : '',
      (p && p.key_set && !p.key_plain) ? '已保存（留空保持不变）' : 'sk-... 或 ${VAR}');
    var eye = el('button', 'key-eye', '👁');
    eye.type = 'button';
    eyeWrap.appendChild(plainIn); eyeWrap.appendChild(eye);
    wrap.appendChild(seg); wrap.appendChild(envIn); wrap.appendChild(eyeWrap);

    var src = (p && p.key_source === 'plain') ? 'plain' : 'env';
    var touched = false;
    function apply() {
      envBtn.classList.toggle('active', src === 'env');
      plainBtn.classList.toggle('active', src === 'plain');
      envIn.style.display = src === 'env' ? '' : 'none';
      plainIn.style.display = src === 'plain' ? '' : 'none';
      eye.style.display = (src === 'plain' && plainIn.value) ? '' : 'none';
    }
    envBtn.addEventListener('click', function () { if (src !== 'env') touched = true; src = 'env'; apply(); });
    plainBtn.addEventListener('click', function () { if (src !== 'plain') touched = true; src = 'plain'; apply(); });
    envIn.addEventListener('input', function () { touched = true; });
    plainIn.addEventListener('input', function () { touched = true; apply(); });
    eye.addEventListener('click', function () {
      var show = plainIn.type === 'password';
      plainIn.type = show ? 'text' : 'password';
      eye.textContent = show ? '🙈' : '👁';
    });
    apply();
    return {
      node: wrap,
      source: function () { return src; },
      name: function () { return envIn.value.trim(); },
      value: function () { return plainIn.value; },
      touched: function () { return touched; }
    };
  }

  /* ---------- 栏 1：供应商列表 ---------- */
  function renderProvSide() {
    var box = $('#m-prov-list');
    if (!box) return;
    box.innerHTML = '';
    var q = provNameFilter.trim().toLowerCase();

    function provItem(id, label, count, opts) {
      opts = opts || {};
      if (q && label.toLowerCase().indexOf(q) < 0 && (opts.sub || '').toLowerCase().indexOf(q) < 0) return;
      var b = el('button', 'prov-item' + (provSel === id ? ' active' : ''));
      b.type = 'button';
      b.appendChild(el('span', 'pv-dot' + (opts.disabled ? ' off' : '')));
      var nm = el('span', 'pv-name', label);
      if (opts.sub) nm.title = opts.sub;
      b.appendChild(nm);
      b.appendChild(el('span', 'pv-cnt', String(count)));
      if (opts.gear) {
        var g = el('button', 'pv-gear', '⚙');
        g.type = 'button';
        g.title = '编辑供应商连接信息';
        g.addEventListener('click', function (e) {
          e.stopPropagation();
          openProviderDetail(id);
        });
        b.appendChild(g);
      }
      b.addEventListener('click', function () {
        provSel = id;
        modelSel = '';
        renderProvSide();
        renderModelList();
        renderDetailEmpty();
        m3Show('models');
      });
      box.appendChild(b);
    }

    provItem(ALL, '全部模型', modelsCache.length);
    var unattached = modelsOfProvider('');
    if (unattached.length) provItem('', '未归属供应商', unattached.length, { sub: '各条目自带连接信息', disabled: true });
    providersCache.forEach(function (p) {
      provItem(p.id, p.name || p.id, modelsOfProvider(p.id).length, {
        disabled: p.disabled,
        sub: p.base_url,
        gear: true
      });
    });

    if (!box.children.length) {
      box.appendChild(el('div', 'list-empty', q ? '没有匹配的供应商' : '还没有供应商，点下方新建'));
    }
  }

  /* ---------- 栏 2：模型列表 ---------- */
  function currentGroupModels() {
    if (provSel === ALL) return modelsCache.slice();
    return modelsCache.filter(function (m) { return (m.provider_id || '') === provSel; });
  }

  function renderModelList() {
    var box = $('#m-model-list');
    if (!box) return;
    box.innerHTML = '';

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

    if (!list.length) {
      box.appendChild(el('div', 'list-empty', q ? '没有匹配的模型' :
        (modelsCache.length ? '该分组下没有模型' : '还没有模型：点右上角「＋ 添加模型」新建')));
      batchSyncBar();
      return;
    }

    list.forEach(function (m) {
      var row = el('div', 'mrow' +
        (batchMode ? ' batch' : (m.id === modelSel ? ' active' : '')) +
        (batchMode && batchSel[m.id] ? ' sel' : ''));
      if (batchMode) {
        var cb = mkInput('checkbox');
        cb.className = 'row-check';
        cb.checked = !!batchSel[m.id];
        cb.addEventListener('click', function (e) { e.stopPropagation(); });
        cb.addEventListener('change', function () {
          if (cb.checked) batchSel[m.id] = true; else delete batchSel[m.id];
          row.classList.toggle('sel', cb.checked);
          batchSyncBar();
        });
        row.appendChild(cb);
      }
      var main = el('div', 'mrow-main');
      var name = el('div', 'mrow-name', m.name || m.id);
      if (m.id === activeModelId) name.appendChild(el('span', 'badge accent', '当前'));
      if (m.vision === true) name.appendChild(el('span', 'badge ok', '图'));
      if (m.video === true) name.appendChild(el('span', 'badge ok', '视频'));
      main.appendChild(name);

      var meta = m.id + ' · 上下文 ' + fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out);
      if (m.rpm > 0) meta += ' · 限 ' + m.rpm + ' RPM';
      if (provSel === ALL) meta += ' · ' + ((m.provider_id && findProvider(m.provider_id))
        ? (findProvider(m.provider_id).name || m.provider_id) : '未归属');
      main.appendChild(el('div', 'mrow-id', meta));
      row.appendChild(main);

      var side = el('div', 'mrow-side');
      side.appendChild(el('span', 'badge ' + (m.key_set ? 'ok' : 'err'), m.key_set ? '密钥✓' : '无密钥'));
      if (m.id !== activeModelId) {
        side.appendChild(button('设为当前', 'btn small', function (e) {
          e.stopPropagation();
          applyModel(m.id);
        }));
      }
      row.appendChild(side);

      row.addEventListener('click', function () {
        if (batchMode) {
          if (batchSel[m.id]) delete batchSel[m.id]; else batchSel[m.id] = true;
          row.classList.toggle('sel', !!batchSel[m.id]);
          var cb2 = row.querySelector('input.row-check');
          if (cb2) cb2.checked = !!batchSel[m.id];
          batchSyncBar();
          return;
        }
        openModelDetail(m.id);
      });
      box.appendChild(row);
    });
    batchSyncBar();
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
    btn.classList.toggle('primary', on);
    btn.textContent = on ? '退出批量' : '批量管理';
    $('#m-batch-bar').classList.toggle('hidden', !on);
    $('#m-batch-panel').classList.add('hidden');
    $('#m-batch-panel').innerHTML = '';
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
      rpm: patch.rpm !== undefined ? patch.rpm : Math.max(0, m.rpm || 0)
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
    var wrap = el('div', 'key-seg cap');
    var state = 'keep';
    [['keep', '不修改'], ['unset', '不声明'], ['yes', '支持'], ['no', '不支持']].forEach(function (pair) {
      var b = el('button', null, pair[1]);
      b.type = 'button';
      b.dataset.cap = pair[0];
      if (pair[0] === state) b.classList.add('active');
      b.addEventListener('click', function () {
        state = pair[0];
        $$('button', wrap).forEach(function (x) { x.classList.toggle('active', x.dataset.cap === state); });
      });
      wrap.appendChild(b);
    });
    return {
      node: wrap,
      get: function () {
        if (state === 'keep') return undefined;
        if (state === 'unset') return null;
        return state === 'yes';
      }
    };
  }

  function batchChips(presets, target) {
    var box = el('span', 'bp-chips');
    presets.forEach(function (v) {
      var b = el('button', 'ctx-chip', fmtCtxSlot(v));
      b.type = 'button';
      b.title = v + ' tokens';
      b.addEventListener('click', function () { target.value = String(v); });
      box.appendChild(b);
    });
    return box;
  }

  function toggleBatchPanel(kind) {
    var panel = $('#m-batch-panel');
    if (batchPanelKind === kind) {
      batchPanelKind = '';
      panel.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }
    batchPanelKind = kind;
    panel.classList.remove('hidden');
    panel.innerHTML = '';
    var note = el('span', 'note');

    if (kind === 'ctx') {
      var inIn = mkInput('number', '', '留空 = 不改');
      var outIn = mkInput('number', '', '留空 = 不改');
      var r1 = el('div', 'bp-row');
      r1.appendChild(el('span', 'bp-label', '输入上下文'));
      r1.appendChild(inIn);
      r1.appendChild(batchChips(CTX_PRESETS_IN, inIn));
      var r2 = el('div', 'bp-row');
      r2.appendChild(el('span', 'bp-label', '输出上下文'));
      r2.appendChild(outIn);
      r2.appendChild(batchChips(CTX_PRESETS_OUT, outIn));
      var acts = el('div', 'bp-actions');
      acts.appendChild(button('应用到选中', 'btn primary small', function () {
        var patch = {};
        if (inIn.value.trim() !== '') patch.ctx_in = Math.max(1, parseInt(inIn.value, 10) || 0);
        if (outIn.value.trim() !== '') patch.ctx_out = Math.max(1, parseInt(outIn.value, 10) || 0);
        if (patch.ctx_in === undefined && patch.ctx_out === undefined) {
          setNote(note, false, '两项都为空 = 没有要改的内容');
          return;
        }
        batchApply(patch, note);
      }));
      acts.appendChild(note);
      panel.appendChild(r1);
      panel.appendChild(r2);
      panel.appendChild(acts);
      return;
    }

    if (kind === 'rpm') {
      var rpmIn = mkInput('number', '', '留空 = 不改；0 = 取消限制');
      var rr = el('div', 'bp-row');
      rr.appendChild(el('span', 'bp-label', '每分钟上限'));
      rr.appendChild(rpmIn);
      var acts2 = el('div', 'bp-actions');
      acts2.appendChild(button('应用到选中', 'btn primary small', function () {
        if (rpmIn.value.trim() === '') { setNote(note, false, '填一个数值再应用（0 = 取消限制）'); return; }
        batchApply({ rpm: Math.max(0, parseInt(rpmIn.value, 10) || 0) }, note);
      }));
      acts2.appendChild(note);
      panel.appendChild(rr);
      panel.appendChild(acts2);
      return;
    }

    if (kind === 'del') {
      var ids = batchSelectedIds();
      var hasActive = ids.indexOf(activeModelId) >= 0;
      var tip = el('div', 'bp-row');
      tip.textContent = ids.length
        ? ('将删除选中的 ' + ids.length + ' 个模型，不可撤销。' +
          (hasActive ? '其中包含当前生效模型：只从列表移除，当前对话不受影响。' : ''))
        : '还没有勾选任何模型。';
      var actsD = el('div', 'bp-actions');
      var delConfirm = button('确认删除 ' + ids.length + ' 个', 'btn danger-ghost small', function () {
        delConfirm.disabled = true;
        batchDelete(note);
      });
      delConfirm.disabled = !ids.length;
      actsD.appendChild(delConfirm);
      actsD.appendChild(note);
      panel.appendChild(tip);
      panel.appendChild(actsD);
      return;
    }

    if (kind === 'cap') {
      var vis = buildCapSeg4();
      var vid = buildCapSeg4();
      var rv = el('div', 'bp-row');
      rv.appendChild(el('span', 'bp-label', '图片能力'));
      rv.appendChild(vis.node);
      var rvd = el('div', 'bp-row');
      rvd.appendChild(el('span', 'bp-label', '视频能力'));
      rvd.appendChild(vid.node);
      var acts3 = el('div', 'bp-actions');
      acts3.appendChild(button('应用到选中', 'btn primary small', function () {
        var patch = {};
        var v = vis.get();
        var d = vid.get();
        if (v !== undefined) patch.vision = v;
        if (d !== undefined) patch.video = d;
        if (patch.vision === undefined && patch.video === undefined) {
          setNote(note, false, '两项都是「不修改」= 没有要改的内容');
          return;
        }
        batchApply(patch, note);
      }));
      acts3.appendChild(note);
      panel.appendChild(rv);
      panel.appendChild(rvd);
      panel.appendChild(acts3);
      return;
    }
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
      renderModelLayouts();   // 三套布局共用同一份缓存：变了要一起重绘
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
      renderModelLayouts();   // 三套布局共用同一份缓存：变了要一起重绘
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

  // ---------- 模型管理三布局（表格 / 看板 / 工作台） ----------
  //
  // 三套布局与下面的「经典」三 tab 并列，是同一份 modelsCache / providersCache
  // 的四种呈现，不是四份数据：所有写操作仍走 refreshModelViews() 这一个出口。
  //
  // 为什么挂在设置页里而不是各开一页：
  //   · 模型库只有一个数据源，分成独立页面就得各自处理令牌 cookie 与「改完刷新主界面」；
  //   · 设置页是用户已经在的地方，多一个「跳去别处改模型」的入口反而容易两边不一致。
  //
  // 因此布局是**页内**的：#model-layouts 是挂载点，切到「经典」时整块 display:none
  // 把下面的三 tab 放出来，两套视图不同时在场（同时在场会让 .prov-md 双栏高度链失效）。
  //
  // 零件（表单 / 三态控件 / 上下文档位 / 发现面板）是三套布局共用的：
  // 同一件事在三个布局里各写一遍，是这类改动最容易出分叉的地方 —— 比如某个布局
  // 忘了 inherit_key，就会给用户留下「改挂供应商后密钥还是旧的」这种只在某一屏复现的坑。
  const ML_LAYOUT_KEY = 'cf_models_layout';
  const ML_LAYOUTS = [
    { id: 'table', name: '表格' },
    { id: 'cards', name: '看板' },
    { id: 'studio', name: '工作台' },
    { id: 'classic', name: '经典' }
  ];
  // 默认落在「经典」（m3 三栏）：那是模型页当前的样子，三套新布局是可选视图，
  // 不是默认 —— 一上线就把用户看到的界面换掉，不是加个布局该做的事。
  let mlLayout = 'classic';
  try {
    const saved = localStorage.getItem(ML_LAYOUT_KEY);
    if (saved && ML_LAYOUTS.some(function (l) { return l.id === saved; })) mlLayout = saved;
  } catch (e) { /* 隐私模式：忽略，用默认经典 */ }
  // 各布局自己的瞬时状态（选中项 / 筛选 / 展开的发现面板）。放这里而不是散进渲染函数里，
  // 是为了让重绘（refreshModelViews）不至于把它们清零。
  const mlState = {
    table: { q: '', prov: '', sel: {}, sortKey: 'name', sortDir: 1 },
    cards: { q: '', filter: 'all', sel: null, discover: null },
    studio: { sel: null, q: '', folded: {} }
  };

  // ---------- 三布局共用零件 ----------
  function mlHost() { return document.getElementById('model-layouts'); }
  function mlSections() { return document.querySelector('#page-models'); }

  // 统一出口：一处请求 + 一处错误兜底。
  // 这里不散落请求是有的意的 —— 三套布局共 8 个调用点，抄 8 遍迟早漏掉一个 .catch。
  // 走 api() 这条统一封装（AGENTS.md 18）：它已经把网络异常兜成 {ok:false,...}。
  function mlApi(path, body) {
    const opts = body === undefined ? { method: 'GET' } : { method: 'POST', body: body };
    return api(path, opts).then(function (res) {
      const d = res.data || {};
      if (d.ok === undefined) d.ok = res.ok;
      if (!d.ok && !d.error) d.error = '请求失败（HTTP ' + res.status + '）';
      return d;
    });
  }
  function mlNote(node, state, msg) {
    if (!node) return;
    node.className = 'ml-note ' + (state === true ? 'ok' : state === false ? 'err' : '');
    node.textContent = msg || '';
  }
  function mlBtn(text, cls, onClick) {
    const b = button(text, 'ml-btn ' + (cls || ''), onClick);
    return b;
  }
  function mlBox(label, ctrl, wide) {
    const f = el('label', 'ml-fbox' + (wide ? ' wide' : ''));
    f.appendChild(el('span', null, label));
    f.appendChild(ctrl);
    return f;
  }
  function mlKeyLabel(m) {
    const p = m.provider_id ? findProvider(m.provider_id) : null;
    if (!p) return m.key_set ? '条目自带' : '无密钥';
    return providerKeyLabel(p);
  }
  function mlCapabilityBadges(m, host) {
    // 只标显式声明过的（与经典视图同一条纪律）：models.yaml 多数条目没写这两个字段，
    // 全标出来等于没标；而「声明支持」才是用户要一眼看到的信息。
    if (m.vision === true) host.appendChild(el('span', 'ml-badge ok', '图'));
    if (m.video === true) host.appendChild(el('span', 'ml-badge ok', '视频'));
    return host;
  }

  // 三态能力控件：不声明 / 支持 / 不支持。
  // 「不声明」是独立一档，不是「不支持」的另一种写法 —— 误勾成「不支持」会让模型永久收不到图，
  // 而用户只能靠「试试取消勾选」才发现是自己配错了（AGENTS.md 16b）。
  function mlTri(value, onChange) {
    const wrap = el('span', 'ml-seg tri');
    const btns = {};
    [['unset', '不声明'], ['yes', '支持'], ['no', '不支持']].forEach(function (pair) {
      const b = button(pair[1], '', function () {
        set(pair[0]);
        onChange(pair[0] === 'unset' ? null : pair[0] === 'yes');
      });
      b.dataset.v = pair[0];
      btns[pair[0]] = b;
      wrap.appendChild(b);
    });
    function set(v) {
      Object.keys(btns).forEach(function (k) { btns[k].classList.toggle('on', k === v); });
    }
    set(value === null || value === undefined ? 'unset' : (value ? 'yes' : 'no'));
    return { node: wrap, set: set };
  }

  // 模型表单：三套布局共用的字段集。返回 { node, read() }。
  // read() 产出与经典 buildModelEditor 同一形状的请求体（含 inherit_key）。
  function mlModelForm(m, opts) {
    const o = opts || {};
    const isNew = !m;
    const grid = el('div', 'ml-grid2');
    let vision = m ? (m.vision === undefined ? null : m.vision) : null;
    let video = m ? (m.video === undefined ? null : m.video) : null;
    let providerId = m ? (m.provider_id || '') : (o.providerId || '');

    const provSel = el('select', 'ml-sel');
    providersCache.forEach(function (p) {
      const opt = el('option', null, (p.name || p.id) + (p.disabled ? '（已停用）' : ''));
      opt.value = p.id;
      provSel.appendChild(opt);
    });
    const noneOpt = el('option', null, '未归属（自带地址 / 密钥）');
    noneOpt.value = '';
    provSel.appendChild(noneOpt);
    provSel.value = providerId;
    grid.appendChild(mlBox('归属供应商', provSel));

    const nameIn = mkInput('text', (m && m.name) || '', '界面显示名称');
    nameIn.className = 'ml-inp';
    const idIn = mkInput('text', (m && m.id) || '', '如 gpt-4o');
    idIn.className = 'ml-inp';
    grid.appendChild(mlBox('显示名称', nameIn));
    grid.appendChild(mlBox('模型 id', idIn));

    const inherit = el('div', 'ml-ro');
    grid.appendChild(mlBox('请求地址 / 密钥（继承）', inherit, true));

    // 未归属时才需要自带连接信息：选定了供应商就隐藏，避免两处都能填、语义打架。
    const own = el('div', 'ml-grid2');
    own.style.gridColumn = '1/-1';
    const urlIn = mkInput('text', (m && m.base_url) || '', 'https://api.example.com/v1');
    urlIn.className = 'ml-inp';
    const protoSel = el('select', 'ml-sel');
    ['openai', 'anthropic'].forEach(function (v) {
      const opt = el('option', null, v === 'anthropic' ? 'Anthropic' : 'OpenAI');
      opt.value = v;
      protoSel.appendChild(opt);
    });
    protoSel.value = (m && m.protocol) || 'openai';
    const keyIn = mkInput('password', '', 'sk-… 或 ${VAR}（留空保持不变）');
    keyIn.className = 'ml-inp';
    own.appendChild(mlBox('Base URL（未归属时必填）', urlIn));
    own.appendChild(mlBox('兼容协议', protoSel));
    own.appendChild(mlBox('密钥（未归属时必填）', keyIn, true));
    grid.appendChild(own);

    const ctxIn = buildCtxPicker((m && m.ctx_in) || 262144, CTX_PRESETS_IN, 262144);
    const ctxOut = buildCtxPicker((m && m.ctx_out) || 131072, CTX_PRESETS_OUT, 131072);
    grid.appendChild(mlBox('上下文 · 输入 tokens', ctxIn.node));
    grid.appendChild(mlBox('上下文 · 输出 tokens', ctxOut.node));

    const capWrap = el('div');
    const vTri = mlTri(vision, function (v) { vision = v; });
    const dTri = mlTri(video, function (v) { video = v; });
    const vRow = el('div', 'ml-caprow');
    vRow.appendChild(el('span', null, '图片'));
    vRow.appendChild(vTri.node);
    capWrap.appendChild(vRow);
    const dRow = el('div', 'ml-caprow');
    dRow.appendChild(el('span', null, '视频'));
    dRow.appendChild(dTri.node);
    capWrap.appendChild(dRow);
    grid.appendChild(mlBox('多模态能力（三态）', capWrap, true));
    grid.appendChild(mlBox('', el('p', 'ml-hint warn',
      '「不声明」= 系统不知道，会照常发送、失败后自动记住；误勾「不支持」会让该模型永久收不到图片。'), true));

    const rpmIn = mkInput('number', m && m.rpm > 0 ? String(m.rpm) : '', '留空 = 不限制');
    rpmIn.className = 'ml-inp';
    rpmIn.min = '0';
    grid.appendChild(mlBox('每分钟请求上限 RPM', rpmIn));

    function syncInherit() {
      const p = providerId ? findProvider(providerId) : null;
      if (p) {
        inherit.textContent = '继承自「' + (p.name || p.id) + '」：' + p.base_url +
          ' · 密钥 ' + providerKeyLabel(p) + ' → 同供应商下切换模型不必重填';
        own.style.display = 'none';
      } else {
        inherit.textContent = '未归属供应商：地址 / 协议 / 密钥需在这里填写';
        own.style.display = '';
      }
    }
    provSel.addEventListener('change', function () {
      providerId = provSel.value;
      syncInherit();
    });
    syncInherit();

    if (o.hideConnection) {
      // 看板/工作台里连接信息归供应商管，模型表单不再重复出现地址与密钥。
      grid.removeChild(inherit);
      own.remove();
    }

    function read() {
      const body = {
        id: idIn.value.trim(),
        model: idIn.value.trim(),
        name: nameIn.value.trim() || idIn.value.trim(),
        provider_id: providerId,
        ctx_in: ctxIn.value(),
        ctx_out: ctxOut.value(),
        rpm: Math.max(0, parseInt(rpmIn.value, 10) || 0),
        vision: vision,
        video: video
      };
      if (providerId) {
        // 继承：清掉条目上历史遗留的自带密钥，否则它会一直压着供应商的。
        body.inherit_key = true;
      } else {
        // hideConnection 时地址/协议/密钥的输入框不在树上（它们归供应商或原条目管）。
        // 这时**必须**回带原值，否则改个显示名就会把未归属条目的地址清空 ——
        // 那是用户填的、且列表视图拿不到的东西，清掉就没了。
        body.base_url = (o.hideConnection && m) ? (m.base_url || '') : urlIn.value.trim();
        body.protocol = (o.hideConnection && m) ? (m.protocol || 'openai') : protoSel.value;
        if (o.hideConnection && m) {
          body.key_source = m.key_source || 'env';
          body.key_name = m.key_name || '';
        } else {
          body.key_source = 'plain';
          body.key_value = keyIn.value;
        }
      }
      return body;
    }
    return { node: grid, read: read, providerSel: provSel, setProvider: function (v) { providerId = v; provSel.value = v; syncInherit(); } };
  }

  // 模型保存：三套布局统一走这里，成功后由 refreshModelViews() 重绘。
  function mlSaveModel(body, okMsg, onFail) {
    if (!body.id) {
      if (onFail) onFail('模型 id 不能为空');
      return Promise.resolve(false);
    }
    return mlApi('/api/models/save', body).then(function (d) {
      if (!d.ok) {
        if (onFail) onFail(d.error || '保存失败');
        return false;
      }
      showBanner(okMsg || ('已保存 ' + body.id), 'info');
      return refreshModelViews().then(function () { return true; });
    });
  }
  function mlDeleteModel(id, label) {
    return mlApi('/api/models/delete', { model: id }).then(function (d) {
      if (!d.ok) {
        showBanner('删除失败：' + (d.error || '未知错误'), 'error');
        return false;
      }
      showBanner('已删除 ' + (label || id), 'info');
      delete mlState.table.sel[id];
      return refreshModelViews().then(function () { return true; });
    });
  }
  function mlDeleteProvider(p) {
    const n = modelsOfProvider(p.id).length;
    return mlApi('/api/providers/delete', { provider: p.id }).then(function (d) {
      if (!d.ok) {
        showBanner('删除失败：' + (d.error || '未知错误'), 'error');
        return false;
      }
      showBanner('已删除供应商' + (n ? '，其下 ' + n + ' 个模型转为未归属' : ''), 'info');
      return refreshModelViews().then(function () { return true; });
    });
  }
  function mlApplyModel(id) {
    // 复用经典的 applyModel：它内部会 showPage('general') 跳回主界面 —— 这里要留在设置页，
    // 所以自己发一次请求，成功后只重绘本视图。
    return mlApi('/api/models/apply', { model: id }).then(function (d) {
      if (!d.ok) {
        showBanner('应用失败：' + (d.error || '未知错误'), 'error');
        return false;
      }
      showBanner('已切换生效模型', 'info');
      return refreshModelViews().then(function () { return true; });
    });
  }

  // 上游模型发现面板：拉取 → 筛选 → 勾选 → 批量添加。三套布局共用。
  function mlDiscoverPanel(providerId, onDone) {
    const box = el('div', 'ml-disc');
    let items = [], pick = {};
    const pid = providerId || (providersCache[0] ? providersCache[0].id : '');

    const hd = el('div', 'ml-disc-hd');
    hd.appendChild(el('span', null, '上游可用模型'));
    const status = el('span', 'ml-tag', '未拉取');
    hd.appendChild(status);
    box.appendChild(hd);

    const tools = el('div', 'ml-disc-hd');
    tools.style.borderBottom = '1px solid var(--border)';
    const filter = mkInput('text', '', '筛选模型 id…');
    filter.className = 'ml-inp';
    filter.style.flex = '1';
    const fetchBtn = button('拉取', 'sm', fetchUpstream);
    fetchBtn.className = 'ml-btn sm';
    tools.appendChild(filter);
    tools.appendChild(fetchBtn);
    box.appendChild(tools);

    const listBox = el('div', 'ml-disc-list');
    box.appendChild(listBox);
    const ft = el('div', 'ml-disc-ft');
    const cnt = el('span', 'ml-note');
    const addBtn = button('添加选中', 'sm primary', commit);
    addBtn.className = 'ml-btn sm primary';
    addBtn.disabled = true;
    const spacer = el('span', 'ml-sp');
    ft.appendChild(cnt);
    ft.appendChild(spacer);
    ft.appendChild(addBtn);
    box.appendChild(ft);

    function sync() {
      const n = Object.keys(pick).length;
      cnt.textContent = (items.length ? '共 ' + items.length + ' 个' : '') + (n ? '，已选 ' + n + ' 个' : '');
      addBtn.disabled = n === 0;
      addBtn.textContent = n ? ('添加选中（' + n + '）') : '添加选中';
    }
    function draw() {
      const q = (filter.value || '').trim().toLowerCase();
      listBox.innerHTML = '';
      const shown = items.filter(function (m) {
        return !q || (m.id || '').toLowerCase().indexOf(q) >= 0 || (m.name || '').toLowerCase().indexOf(q) >= 0;
      });
      if (!shown.length) {
        listBox.appendChild(el('div', 'ml-disc-empty', items.length ? '没有匹配的模型' : '点「拉取」获取上游模型'));
        sync();
        return;
      }
      shown.forEach(function (m) {
        const row = el('label', 'ml-disc-item' + (m.in_library ? ' added' : ''));
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!pick[m.id];
        // 已在库中：不可选。批量添加的语义是「补进上游还没有的」，
        // 覆盖会悄悄改掉用户手调过的上下文上限等设置。
        cb.disabled = !!m.in_library;
        cb.addEventListener('change', function () {
          if (cb.checked) pick[m.id] = true; else delete pick[m.id];
          sync();
        });
        row.appendChild(cb);
        row.appendChild(el('span', 'id', m.id));
        if (m.in_library) row.appendChild(el('span', 'ml-tag', '已在库'));
        listBox.appendChild(row);
      });
      sync();
    }
    function fetchUpstream() {
      status.className = 'ml-tag';
      status.textContent = '拉取中…';
      items = [];
      pick = {};
      listBox.innerHTML = '';
      sync();
      mlApi('/api/models/discover', { provider_id: pid }).then(function (d) {
        if (!d.ok) {
          status.className = 'ml-tag';
          status.textContent = '失败';
          status.title = d.error || '';
          draw();
          return;
        }
        items = d.models || [];
        filter.value = '';
        status.className = 'ml-badge ok';
        status.textContent = items.length + ' 个';
        draw();
      });
    }
    function commit() {
      const ids = Object.keys(pick);
      if (!ids.length) return;
      const selected = {};
      items.forEach(function (m) { selected[m.id] = m; });
      mlApi('/api/models/save_batch', {
        provider_id: pid,
        ctx_in: 262144,
        ctx_out: 131072,
        models: ids.map(function (id) {
          const hit = selected[id] || {};
          return { id: id, name: (hit.name && hit.name !== id) ? hit.name : '' };
        })
      }).then(function (d) {
        if (!d.ok) {
          showBanner('批量添加失败：' + (d.error || '未知错误'), 'error');
          return;
        }
        showBanner('已添加 ' + d.added + ' 个模型' + (d.skipped ? '，跳过已存在 ' + d.skipped + ' 个' : ''), 'info');
        if (onDone) onDone();
        refreshModelViews();
      });
    }
    filter.addEventListener('input', draw);
    draw();
    return box;
  }

  // 模型编辑弹层：A 的表格行与 B 的卡片都点「编辑」进这里，
  // C 的工作台是就地编辑（不用弹层）—— 那是它与另两套的主要差别。
  function mlOpenModelDialog(m, providerId) {
    const mask = el('div', 'ml-mask ml-modal-mask');
    const modal = el('div', 'ml-modal');
    mask.appendChild(modal);
    document.body.appendChild(mask);
    const isNew = !m;

    const head = el('header');
    head.appendChild(el('h2', null, isNew ? '新建模型' : '编辑模型 · ' + (m.name || m.id)));
    const x = button('✕', 'x', close);
    x.className = 'ml-x';
    head.appendChild(x);
    modal.appendChild(head);

    const body = el('div', 'body');
    const form = mlModelForm(m, { providerId: providerId });
    body.appendChild(form.node);
    modal.appendChild(body);

    const foot = el('footer');
    const note = el('span', 'ml-note');
    const discBtn = button('获取模型列表', '', function () {
      openDisc();
    });
    discBtn.className = 'ml-btn';
    const cancelBtn = button('取消', '', close);
    cancelBtn.className = 'ml-btn';
    const saveBtn = button(isNew ? '添加模型' : '保存', 'primary', save);
    saveBtn.className = 'ml-btn primary';
    const spacer = el('span', 'ml-sp');
    foot.appendChild(note);
    foot.appendChild(spacer);
    foot.appendChild(discBtn);
    foot.appendChild(cancelBtn);
    foot.appendChild(saveBtn);
    modal.appendChild(foot);

    function close() { mask.remove(); }
    function openDisc() {
      close();
      const pid = form.providerSel.value;
      if (!pid) {
        showBanner('先选定供应商再拉取上游模型（未归属条目请先保存）', 'warn');
        return;
      }
      mlOpenDiscoverDialog(pid);
    }
    function save() {
      const body2 = form.read();
      if (!body2.id) {
        mlNote(note, false, '模型 id 不能为空');
        return;
      }
      saveBtn.disabled = true;
      mlNote(note, null, '保存中…');
      mlSaveModel(body2, isNew ? '已添加 ' + body2.id : '已保存 ' + body2.id, function (msg) {
        mlNote(note, false, msg);
        saveBtn.disabled = false;
      }).then(function (ok) { if (ok) close(); });
    }
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    requestAnimationFrame(function () { mask.classList.add('on'); });
    return mask;
  }

  function mlOpenDiscoverDialog(providerId) {
    const mask = el('div', 'ml-mask ml-modal-mask');
    const modal = el('div', 'ml-modal');
    mask.appendChild(modal);
    document.body.appendChild(mask);
    const head = el('header');
    head.appendChild(el('h2', null, '获取上游模型'));
    const x = button('✕', 'x', close);
    x.className = 'ml-x';
    head.appendChild(x);
    modal.appendChild(head);
    const body = el('div', 'body');
    const panel = mlDiscoverPanel(providerId, function () { close(); });
    body.appendChild(panel);
    modal.appendChild(body);
    function close() { mask.remove(); }
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    requestAnimationFrame(function () { mask.classList.add('on'); });
    return mask;
  }

  // 原位二次确认删除：不用 confirm()，它会把整页阻塞掉。
  // busy 防连点是必须的 —— 确认到响应回来之间不禁用，手快就发两次 DELETE，
  // 第二次 404 会表现成「删除报错」。
  function mlAskDelete(anchor, label, run) {
    const pop = el('div', 'ml-pop');
    pop.appendChild(el('span', 'msg', '确认删除「' + label + '」？'));
    const ok = button('确认删除', 'danger', function () {
      if (busy) return;
      busy = true;
      ok.disabled = true;
      Promise.resolve(run()).then(close);
    });
    ok.className = 'ml-btn sm danger';
    const no = button('取消', '', close);
    no.className = 'ml-btn sm';
    pop.appendChild(ok);
    pop.appendChild(no);
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = Math.min(window.innerHeight - 60, Math.max(8, r.bottom + 6)) + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    let busy = false;
    function close() { pop.remove(); }
    setTimeout(function () {
      document.addEventListener('click', function h(e) {
        if (!pop.contains(e.target)) { close(); document.removeEventListener('click', h); }
      });
    }, 0);
  }

  // ---------- 布局 A：表格控制台 ----------
  // 与经典列表的差别不在皮肤，而在**操作模型**：一屏一张表 + 多选批量改。
  // 经典是一行一次操作（设为当前 / 编辑 / 删除），改 8 个模型的限速要点 8 次。
  function mlRenderTable(host) {
    const st = mlState.table;
    const bar = el('div', 'ml-bar');

    const search = el('div', 'ml-search');
    const qIn = mkInput('search', st.q, '搜索名称 / 模型 id / 供应商…');
    search.appendChild(qIn);
    bar.appendChild(search);

    const provSel = el('select', 'ml-sel');
    const allOpt = el('option', null, '全部供应商');
    allOpt.value = '';
    provSel.appendChild(allOpt);
    providersCache.forEach(function (p) {
      const o = el('option', null, (p.name || p.id) + '（' + modelsOfProvider(p.id).length + '）');
      o.value = p.id;
      provSel.appendChild(o);
    });
    const noneOpt = el('option', null, '未归属供应商');
    noneOpt.value = '__none';
    provSel.appendChild(noneOpt);
    provSel.value = st.prov;
    bar.appendChild(provSel);

    const activeSel = el('select', 'ml-sel');
    modelsCache.forEach(function (m) {
      const p = m.provider_id ? findProvider(m.provider_id) : null;
      const o = el('option', null, (p ? (p.name || p.id) + ' / ' : '') + (m.name || m.id));
      o.value = m.id;
      activeSel.appendChild(o);
    });
    activeSel.value = activeModelId;
    activeSel.addEventListener('change', function () { mlApplyModel(activeSel.value); });
    bar.appendChild(activeSel);

    const spacer = el('span', 'ml-sp');
    bar.appendChild(spacer);
    bar.appendChild(mlBtn('供应商管理', '', mlOpenProviderDrawer));
    bar.appendChild(mlBtn('＋ 新建模型', 'primary', function () { mlOpenModelDialog(null); }));
    host.appendChild(bar);

    // 批量条：只在有选中时出现，避免常驻一排灰按钮。
    const selIds = Object.keys(st.sel).filter(function (id) { return st.sel[id]; });
    const batch = el('div', 'ml-batch');
    if (selIds.length) {
      const b = el('span');
      b.appendChild(document.createTextNode('已选 '));
      b.appendChild(el('b', null, String(selIds.length)));
      b.appendChild(document.createTextNode(' 项'));
      batch.appendChild(b);
      batch.appendChild(mlBtn('设为当前', 'sm', function () { mlApplyModel(selIds[0]); }));
      batch.appendChild(mlBtn('批量限速…', 'sm', function () { mlBatchRpm(selIds); }));
      batch.appendChild(mlBtn('批量改供应商…', 'sm', function () { mlBatchMove(selIds); }));
      batch.appendChild(mlBtn('批量删除', 'sm danger', function () {
        if (!confirm('确认删除选中的 ' + selIds.length + ' 个模型？此操作不可撤销。')) return;
        mlBatchDelete(selIds);
      }));
      batch.appendChild(mlBtn('清除选择', 'sm ghost', function () {
        st.sel = {};
        renderModelLayouts();
      }));
    } else {
      const all = el('label', '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.addEventListener('change', function () {
        mlTableRows().forEach(function (m) {
          if (cb.checked) st.sel[m.id] = true; else delete st.sel[m.id];
        });
        renderModelLayouts();
      });
      all.appendChild(cb);
      all.appendChild(document.createTextNode('全选本页'));
      batch.appendChild(all);
    }
    host.appendChild(batch);

    // 过滤 + 排序
    function rows() {
      const q = (st.q || '').trim().toLowerCase();
      let list = modelsCache.filter(function (m) {
        if (st.prov && m.provider_id !== st.prov) return false;
        if (!q) return true;
        const p = m.provider_id ? findProvider(m.provider_id) : null;
        return ((m.name || '') + ' ' + m.id + ' ' + (p ? (p.name || p.id) : '')).toLowerCase().indexOf(q) >= 0;
      });
      function keyOf(m) {
        const p = m.provider_id ? findProvider(m.provider_id) : null;
        switch (st.sortKey) {
          case 'id': return m.id.toLowerCase();
          case 'provider': return p ? (p.name || p.id) : '￿';
          case 'ctx': return m.ctx_in || 0;
          case 'rpm': return m.rpm || 0;
          default: return (m.name || m.id).toLowerCase();
        }
      }
      list.sort(function (a, b) {
        const x = keyOf(a), y = keyOf(b);
        return (x > y ? 1 : x < y ? -1 : 0) * st.sortDir;
      });
      return list;
    }
    function mlTableRows() { return rows(); }

    const wrap = el('div', 'ml-table-wrap');
    const table = el('table', 'ml-table');
    const thead = el('thead');
    const hr = el('tr');
    const cols = [
      ['', 'cb'], ['名称', 'name'], ['模型 id', 'id'], ['供应商', 'provider'],
      ['协议', ''], ['上下文 入/出', 'ctx'], ['RPM', 'rpm'], ['密钥', ''], ['能力', ''], ['', 'act']
    ];
    const SORTABLE = ['name', 'id', 'provider', 'ctx', 'rpm'];
    cols.forEach(function (c) {
      const cls = c[1] === 'act' ? 'c-act' : (c[1] === 'ctx' || c[1] === 'rpm' ? 'c-dim' : '');
      const th = el('th', cls, c[0]);
      if (SORTABLE.indexOf(c[1]) >= 0) {
        th.className = cls;
        th.dataset.k = c[1];
        th.title = '按「' + c[0] + '」排序';
        if (st.sortKey === c[1]) th.classList.add('sorted');
        th.appendChild(el('span', 'arrow', st.sortKey === c[1] ? (st.sortDir > 0 ? '↑' : '↓') : '↕'));
        th.addEventListener('click', function () {
          if (st.sortKey === c[1]) st.sortDir = -st.sortDir;
          else { st.sortKey = c[1]; st.sortDir = 1; }
          renderModelLayouts();
        });
      }
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el('tbody');
    const list = rows();
    if (!list.length) {
      const tr = el('tr');
      const td = el('td', 'ml-empty', modelsCache.length ? '没有匹配的模型' : '还没有模型：点右上角「＋ 新建模型」，或先建一个供应商再从上游批量拉取');
      td.colSpan = cols.length;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    list.forEach(function (m) {
      const p = m.provider_id ? findProvider(m.provider_id) : null;
      const tr = el('tr');
      if (st.sel[m.id]) tr.classList.add('sel-row');
      if (m.id === activeModelId) tr.classList.add('active-row');

      const cbTd = el('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!st.sel[m.id];
      cb.addEventListener('change', function () {
        if (cb.checked) st.sel[m.id] = true; else delete st.sel[m.id];
        renderModelLayouts();
      });
      cbTd.appendChild(cb);
      tr.appendChild(cbTd);

      const nameTd = el('td');
      const nameWrap = el('div', 'ml-name');
      nameWrap.appendChild(el('b', null, m.name || m.id));
      if (m.id === activeModelId) nameWrap.appendChild(el('span', 'ml-badge cur', '当前'));
      mlCapabilityBadges(m, nameWrap);
      nameTd.appendChild(nameWrap);
      tr.appendChild(nameTd);

      const idTd = el('td', 'c-id', m.id);
      idTd.title = m.id;
      tr.appendChild(idTd);

      const provTd = el('td');
      const pill = el('span', 'ml-pill' + (p ? '' : ' none'));
      if (p) {
        pill.appendChild(el('span', 'ml-dot' + (p.disabled ? ' off' : '')));
        pill.appendChild(el('span', null, p.name || p.id));
      } else {
        pill.textContent = '未归属';
      }
      provTd.appendChild(pill);
      tr.appendChild(provTd);

      tr.appendChild(el('td', 'c-dim', (p ? p.protocol : m.protocol) || 'openai'));
      tr.appendChild(el('td', 'c-dim', fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out)));
      tr.appendChild(el('td', 'c-dim', m.rpm > 0 ? (m.rpm + '/min') : '不限'));

      const keyTd = el('td');
      keyTd.appendChild(el('span', 'ml-badge ' + (m.key_set ? 'plain' : 'err'), mlKeyLabel(m)));
      tr.appendChild(keyTd);

      const capTd = el('td');
      if (m.vision === undefined) capTd.appendChild(el('span', 'ml-tag', '图未声明'));
      if (m.video === undefined) capTd.appendChild(el('span', 'ml-tag', '视频未声明'));
      tr.appendChild(capTd);

      const actTd = el('td', 'c-act');
      if (m.id !== activeModelId) actTd.appendChild(mlBtn('设为当前', 'sm ghost', function () { mlApplyModel(m.id); }));
      actTd.appendChild(mlBtn('编辑', 'sm ghost', function () { mlOpenModelDialog(m); }));
      const delBtn = mlBtn('删除', 'sm ghost', function (e) {
        mlAskDelete(delBtn, m.name || m.id, function () { return mlDeleteModel(m.id, m.name || m.id); });
      });
      delBtn.style.color = 'var(--danger)';
      actTd.appendChild(delBtn);
      tr.appendChild(actTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    host.appendChild(wrap);

    qIn.addEventListener('input', function () {
      st.q = qIn.value;
      renderModelLayouts();
      // 重绘会换掉输入框，把焦点还给新节点，否则边打字边丢焦点。
      const next = host.querySelector('.ml-search input');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
    provSel.addEventListener('change', function () { st.prov = provSel.value; renderModelLayouts(); });

    function mlBatchDelete(ids) {
      let left = ids.length;
      ids.forEach(function (id) {
        mlApi('/api/models/delete', { model: id }).then(function (d) {
          if (!d.ok) showBanner('删除失败：' + (d.error || '未知错误'), 'error');
          else delete st.sel[id];
          if (--left === 0) {
            showBanner('批量删除完成', 'info');
            refreshModelViews();
          }
        });
      });
    }
    function mlBatchRpm(ids) {
      const raw = prompt('为选中的 ' + ids.length + ' 个模型设置每分钟请求上限（留空 = 不限制）：');
      if (raw === null) return;
      const rpm = Math.max(0, parseInt(raw, 10) || 0);
      let left = ids.length;
      ids.forEach(function (id) {
        const m = modelsCache.filter(function (x) { return x.id === id; })[0];
        if (!m) { if (--left === 0) refreshModelViews(); return; }
        const body = {
          id: m.id, model: m.id, name: m.name,
          provider_id: m.provider_id || '', ctx_in: m.ctx_in, ctx_out: m.ctx_out,
          rpm: rpm, vision: m.vision, video: m.video
        };
        if (m.provider_id) body.inherit_key = true;
        else { body.base_url = m.base_url || ''; body.protocol = m.protocol || 'openai'; body.key_source = m.key_source || 'env'; body.key_name = m.key_name || ''; }
        mlApi('/api/models/save', body).then(function (d) {
          if (!d.ok) showBanner('限速设置失败：' + (d.error || '未知错误'), 'error');
          if (--left === 0) { showBanner('已更新 ' + ids.length + ' 个模型的限速', 'info'); refreshModelViews(); }
        });
      });
    }
    function mlBatchMove(ids) {
      const mask = el('div', 'ml-mask ml-modal-mask');
      const modal = el('div', 'ml-modal');
      modal.style.width = '440px';
      mask.appendChild(modal);
      document.body.appendChild(modal);
      const head = el('header');
      head.appendChild(el('h2', null, '批量改供应商（' + ids.length + ' 个）'));
      const x = button('✕', 'x', function () { mask.remove(); });
      x.className = 'ml-x';
      head.appendChild(x);
      modal.appendChild(head);
      const body = el('div', 'body');
      body.appendChild(el('p', 'ml-hint', '把选中的模型统一改挂到某个供应商下，地址与密钥随之继承。'));
      const sel = el('select', 'ml-sel');
      sel.style.width = '100%';
      providersCache.forEach(function (p) {
        const o = el('option', null, p.name || p.id);
        o.value = p.id;
        sel.appendChild(o);
      });
      const noneO = el('option', null, '未归属（清掉继承，回到自带连接信息）');
      noneO.value = '';
      sel.appendChild(noneO);
      body.appendChild(sel);
      modal.appendChild(body);
      const foot = el('footer');
      const sp = el('span', 'ml-sp');
      const cancel = button('取消', '', function () { mask.remove(); });
      cancel.className = 'ml-btn';
      const ok = button('确认改挂', 'primary', function () {
        const target = sel.value;
        let left = ids.length;
        ids.forEach(function (id) {
          const m = modelsCache.filter(function (y) { return y.id === id; })[0];
          if (!m) { if (--left === 0) refreshModelViews(); return; }
          const body2 = {
            id: m.id, model: m.id, name: m.name, provider_id: target,
            ctx_in: m.ctx_in, ctx_out: m.ctx_out, rpm: m.rpm, vision: m.vision, video: m.video
          };
          if (target) body2.inherit_key = true;
          else { body2.base_url = m.base_url || ''; body2.protocol = m.protocol || 'openai'; body2.key_source = m.key_source || 'env'; body2.key_name = m.key_name || ''; }
          mlApi('/api/models/save', body2).then(function (d) {
            if (!d.ok) showBanner('改挂失败：' + (d.error || '未知错误'), 'error');
            if (--left === 0) {
              mask.remove();
              showBanner('已改挂 ' + ids.length + ' 个模型', 'info');
              refreshModelViews();
            }
          });
        });
      });
      ok.className = 'ml-btn primary';
      foot.appendChild(sp);
      foot.appendChild(cancel);
      foot.appendChild(ok);
      modal.appendChild(foot);
      mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });
      requestAnimationFrame(function () { mask.classList.add('on'); });
    }
  }

  // ---------- 布局 B：卡片看板 ----------
  // 与另两套的差别：模型是「卡片」而不是行，编辑**就地**发生（不弹窗），
  // 供应商天然是一张卡（上一次编辑它的连接信息的位置）。
  function mlRenderCards(host) {
    const st = mlState.cards;
    const shell = el('div', 'ml-b');

    // 左栏：能力筛选 + 供应商
    const rail = el('div', 'ml-rail');
    const g1 = el('div', 'grp');
    g1.appendChild(el('h4', null, '能力筛选'));
    const counts = {
      all: modelsCache.length,
      active: modelsCache.filter(function (m) { return m.id === activeModelId; }).length,
      vision: modelsCache.filter(function (m) { return m.vision === true; }).length,
      video: modelsCache.filter(function (m) { return m.video === true; }).length,
      rpm: modelsCache.filter(function (m) { return m.rpm > 0; }).length
    };
    [['all', '全部模型'], ['active', '当前生效'], ['vision', '支持图片'], ['video', '支持视频'], ['rpm', '有限速']].forEach(function (pair) {
      const b = button('', '', function () { st.filter = pair[0]; renderModelLayouts(); });
      b.className = 'ml-chipfilter' + (st.filter === pair[0] ? ' on' : '');
      b.appendChild(el('span', null, pair[1]));
      b.appendChild(el('span', 'n', String(counts[pair[0]])));
      g1.appendChild(b);
    });
    rail.appendChild(g1);

    const g2 = el('div', 'grp');
    g2.appendChild(el('h4', null, '按供应商'));
    providersCache.forEach(function (p) {
      const b = button('', '', function () {
        st.filter = st.filter === p.id ? 'all' : p.id;
        renderModelLayouts();
      });
      b.className = 'ml-chipfilter' + (st.filter === p.id ? ' on' : '');
      b.appendChild(el('span', 'dot' + (p.disabled ? ' off' : '')));
      b.appendChild(el('span', null, p.name || p.id));
      b.appendChild(el('span', 'n', String(modelsOfProvider(p.id).length)));
      g2.appendChild(b);
    });
    const un = button('', '', function () {
      st.filter = '__none';
      renderModelLayouts();
    });
    un.className = 'ml-chipfilter' + (st.filter === '__none' ? ' on' : '');
    un.appendChild(el('span', null, '未归属'));
    un.appendChild(el('span', 'n', String(modelsCache.filter(function (m) { return !m.provider_id; }).length)));
    g2.appendChild(un);
    rail.appendChild(g2);
    shell.appendChild(rail);

    // 中栏：卡片流
    const board = el('div', 'ml-board');
    const bar = el('div', 'ml-bar');
    const search = el('div', 'ml-search');
    const qIn = mkInput('search', st.q, '搜索模型…');
    search.appendChild(qIn);
    bar.appendChild(search);
    const sp = el('span', 'ml-sp');
    bar.appendChild(sp);
    bar.appendChild(mlBtn('＋ 供应商', '', function () { mlOpenProviderDialog(null); }));
    bar.appendChild(mlBtn('＋ 模型', 'primary', function () {
      const pid = st.filter && st.filter !== 'all' && st.filter !== '__none' ? st.filter : '';
      mlOpenModelDialog(null, pid);
    }));
    board.appendChild(bar);

    function pass(m) {
      const q = (st.q || '').trim().toLowerCase();
      if (q && ((m.name || '') + ' ' + m.id).toLowerCase().indexOf(q) < 0) return false;
      if (st.filter === 'vision') return m.vision === true;
      if (st.filter === 'video') return m.video === true;
      if (st.filter === 'rpm') return m.rpm > 0;
      if (st.filter === 'active') return m.id === activeModelId;
      if (st.filter === '__none') return !m.provider_id;
      return true;
    }

    const cards = el('div', 'ml-cards');
    function providerCard(p, isNone) {
      const card = el('div', 'ml-pcard');
      if (p && p.disabled) card.classList.add('dim');
      const hd = el('div', 'ml-pcard-hd');
      hd.appendChild(el('span', 'ml-dot' + (p && p.disabled ? ' off' : '')));
      const t = el('div', 't');
      t.appendChild(el('b', null, p ? (p.name || p.id) : '未归属'));
      t.appendChild(el('div', 'url', p ? p.base_url : '各条目自带连接信息'));
      hd.appendChild(t);
      if (p) {
        const menu = button('⋯', 'menu', function () { st.sel = { type: 'prov', id: p.id }; renderModelLayouts(); });
        hd.appendChild(menu);
      }
      card.appendChild(hd);
      const meta = el('div', 'ml-pcard-meta');
      const list = modelsOfProvider(p ? p.id : '').filter(pass);
      meta.appendChild(el('span', 'ml-badge info', list.length + ' 个模型'));
      if (p) {
        meta.appendChild(el('span', 'ml-badge ' + (p.disabled ? 'err' : 'ok'), p.disabled ? '已停用' : '已启用'));
        meta.appendChild(el('span', 'ml-badge plain', p.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'));
        meta.appendChild(el('span', 'ml-badge ' + (p.key_set ? 'plain' : 'err'), providerKeyLabel(p)));
      } else {
        meta.appendChild(el('span', 'ml-badge plain', '自带连接信息'));
      }
      card.appendChild(meta);
      // 发现面板按供应商就地展开：它用的就是这个供应商的地址与密钥，天然归位。
      if (p && st.discover === p.id) {
        card.appendChild(mlDiscoverPanel(p.id));
      } else {
        const list2 = el('div', 'ml-mlist');
        modelsOfProvider(p ? p.id : '').filter(pass).forEach(function (m) {
          const isSel = st.sel && st.sel.type === 'model' && st.sel.id === m.id;
          const c = el('div', 'ml-mcard' + (m.id === activeModelId ? ' active' : '') + (isSel ? ' sel' : ''));
          const nm = el('div', 'nm');
          nm.appendChild(el('span', null, m.name || m.id));
          if (m.id === activeModelId) nm.appendChild(el('span', 'ml-badge cur', '当前'));
          mlCapabilityBadges(m, nm);
          c.appendChild(nm);
          c.appendChild(el('div', 'id', m.id));
          const row2 = el('div', 'row2');
          row2.appendChild(el('span', 'ml-tag', fmtCtx(m.ctx_in) + '/' + fmtCtx(m.ctx_out)));
          if (m.rpm > 0) row2.appendChild(el('span', 'ml-badge warn', m.rpm + ' RPM'));
          const acts = el('div', 'acts');
          if (m.id !== activeModelId) acts.appendChild(mlBtn('启用', 'sm', function (e) { e.stopPropagation(); mlApplyModel(m.id); }));
          acts.appendChild(mlBtn('编辑', 'sm', function (e) { e.stopPropagation(); st.sel = { type: 'model', id: m.id }; renderModelLayouts(); }));
          const del = mlBtn('删除', 'sm', function (e) { e.stopPropagation(); mlAskDelete(del, m.name || m.id, function () { return mlDeleteModel(m.id, m.name || m.id); }); });
          del.classList.add('del');
          acts.appendChild(del);
          row2.appendChild(acts);
          c.appendChild(row2);
          c.addEventListener('click', function () { st.sel = { type: 'model', id: m.id }; renderModelLayouts(); });
          list2.appendChild(c);
        });
        const ghost = el('div', 'ml-addghost', '＋ 添加模型到' + (p ? (p.name || p.id) : '本组'));
        ghost.addEventListener('click', function () { mlOpenModelDialog(null, p ? p.id : ''); });
        list2.appendChild(ghost);
        card.appendChild(list2);
      }
      cards.appendChild(card);
    }

    if (st.filter === 'all' || st.filter === '__none') {
      const unModels = modelsOfProvider('').filter(pass);
      if (unModels.length || st.filter === '__none') providerCard(null, true);
    }
    providersCache.forEach(function (p) {
      if (st.filter === 'all' || st.filter === p.id) providerCard(p, false);
    });
    if (!cards.children.length) {
      const empty = el('div', 'ml-pcard');
      empty.appendChild(el('div', 'ml-empty', '没有符合条件的模型：换个筛选，或点上方添加'));
      cards.appendChild(empty);
    }
    board.appendChild(cards);
    shell.appendChild(board);

    // 右栏：检视（就地编辑，不弹窗）
    shell.appendChild(mlInspector(st));

    host.appendChild(shell);
    qIn.addEventListener('input', function () {
      st.q = qIn.value;
      renderModelLayouts();
      const next = host.querySelector('.ml-search input');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
  }

  function mlInspector(st) {
    const box = el('div', 'ml-inspector');
    const sel = st.sel;
    if (!sel) {
      box.appendChild(el('div', 'empty', '选中一张模型卡片或供应商菜单，在这里编辑（不弹窗）'));
      return box;
    }
    const head = el('div', 'ml-bar');
    head.appendChild(el('b', null, sel.type === 'model' ? '编辑模型' : '供应商设置'));
    const sp = el('span', 'ml-sp');
    head.appendChild(sp);
    head.appendChild(mlBtn('✕', 'sm ghost', function () { st.sel = null; renderModelLayouts(); }));
    box.appendChild(head);

    if (sel.type === 'prov') {
      const p = findProvider(sel.id);
      if (!p) { st.sel = null; return box; }
      const form = mlProviderForm(p);
      box.appendChild(form.node);
      const foot = el('div', 'ml-foot');
      const note = el('span', 'ml-note');
      const testBtn = button('测试连接', '', function () {
        mlNote(note, null, '测试中…');
        mlApi('/api/models/discover', { provider_id: p.id }).then(function (d) {
          if (d.ok) mlNote(note, true, '连接正常，上游 ' + (d.models || []).length + ' 个模型可用');
          else mlNote(note, false, '失败：' + (d.error || '未知错误'));
        });
      });
      testBtn.className = 'ml-btn';
      const discBtn = button('获取模型列表', '', function () {
        st.discover = p.id;
        renderModelLayouts();
      });
      discBtn.className = 'ml-btn';
      const saveBtn = button('保存供应商', 'primary', function () {
        const body = form.read();
        mlNote(note, null, '保存中…');
        mlSaveProvider(body).then(function (ok) {
          if (ok) mlNote(note, true, '已保存');
          else mlNote(note, false, '保存失败');
        });
      });
      saveBtn.className = 'ml-btn primary';
      foot.appendChild(note);
      foot.appendChild(el('span', 'ml-sp'));
      foot.appendChild(testBtn);
      foot.appendChild(discBtn);
      foot.appendChild(saveBtn);
      box.appendChild(foot);
      return box;
    }

    const m = modelsCache.filter(function (x) { return x.id === sel.id; })[0];
    if (!m) { st.sel = null; return box; }
    const p = m.provider_id ? findProvider(m.provider_id) : null;
    const info = el('div', 'ml-ro');
    info.textContent = p
      ? (p.name || p.id) + ' · ' + p.base_url + ' · 密钥 ' + providerKeyLabel(p)
      : '未归属：' + (m.base_url || '未设置地址');
    box.appendChild(mlBox('连接来源', info));
    const form = mlModelForm(m, { hideConnection: true });
    box.appendChild(form.node);
    const foot = el('div', 'ml-foot');
    const note = el('span', 'ml-note');
    const applyBtn = button(m.id === activeModelId ? '当前生效中' : '设为当前', '', function () { mlApplyModel(m.id); });
    applyBtn.className = 'ml-btn';
    applyBtn.disabled = m.id === activeModelId;
    const delBtn = button('删除', 'danger', function () {
      mlAskDelete(delBtn, m.name || m.id, function () { return mlDeleteModel(m.id, m.name || m.id); });
    });
    delBtn.className = 'ml-btn danger';
    const saveBtn = button('保存', 'primary', function () {
      const body = form.read();
      const oldId = m.id;
      mlNote(note, null, '保存中…');
      mlSaveModel(body, null, function (msg) { mlNote(note, false, msg); }).then(function (ok) {
        if (!ok) return;
        // 改了 id：老条目已被服务端按新 id 覆盖，这里只更新本地选中态。
        if (oldId !== body.id) st.sel = { type: 'model', id: body.id };
      });
    });
    saveBtn.className = 'ml-btn primary';
    foot.appendChild(note);
    foot.appendChild(el('span', 'ml-sp'));
    foot.appendChild(applyBtn);
    foot.appendChild(delBtn);
    foot.appendChild(saveBtn);
    box.appendChild(foot);
    return box;
  }

  // ---------- 布局 C：三栏工作台 ----------
  // 与另两套的差别：**零弹窗**。选中即编辑，改的是树节点对应的那份配置；
  // 「上游模型发现」常驻右栏，不再需要点开再点关。
  function mlRenderStudio(host) {
    const st = mlState.studio;
    const shell = el('div', 'ml-c');

    // 左：结构树
    const tree = el('div', 'ml-tree');
    const qIn = mkInput('search', st.q, '搜索…');
    qIn.className = 'ml-inp';
    qIn.style.width = '100%';
    qIn.style.marginBottom = '8px';
    tree.appendChild(qIn);
    function pass(m) {
      const q = (st.q || '').trim().toLowerCase();
      if (!q) return true;
      return ((m.name || '') + ' ' + m.id).toLowerCase().indexOf(q) >= 0;
    }
    providersCache.forEach(function (p) {
      const n = button('', '', function () { st.sel = { kind: 'prov', id: p.id }; renderModelLayouts(); });
      n.className = 'ml-tnode' + (st.sel && st.sel.kind === 'prov' && st.sel.id === p.id ? ' sel' : '');
      const tw = el('span', 'tw', st.folded[p.id] ? '▸' : '▾');
      tw.addEventListener('click', function (e) {
        e.stopPropagation();
        st.folded[p.id] = !st.folded[p.id];
        renderModelLayouts();
      });
      n.appendChild(tw);
      n.appendChild(el('span', 'ml-dot' + (p.disabled ? ' off' : '')));
      n.appendChild(el('span', 'lbl', p.name || p.id));
      n.appendChild(el('span', 'cnt', String(modelsOfProvider(p.id).filter(pass).length)));
      tree.appendChild(n);
      if (!st.folded[p.id]) {
        modelsOfProvider(p.id).filter(pass).forEach(function (m) {
          const l = button('', '', function () { st.sel = { kind: 'model', id: m.id }; renderModelLayouts(); });
          l.className = 'ml-tnode leaf' +
            (st.sel && st.sel.kind === 'model' && st.sel.id === m.id ? ' sel' : '') +
            (m.id === activeModelId ? ' active' : '');
          l.appendChild(el('span', 'tw', m.id === activeModelId ? '●' : '·'));
          l.appendChild(el('span', 'lbl', m.name || m.id));
          l.appendChild(el('span', 'cnt', fmtCtx(m.ctx_in)));
          tree.appendChild(l);
        });
      }
    });
    const un = modelsOfProvider('').filter(pass);
    if (un.length) {
      tree.appendChild(el('div', 'ml-tree-sec', '未归属'));
      un.forEach(function (m) {
        const l = button('', '', function () { st.sel = { kind: 'model', id: m.id }; renderModelLayouts(); });
        l.className = 'ml-tnode leaf' +
          (st.sel && st.sel.kind === 'model' && st.sel.id === m.id ? ' sel' : '') +
          (m.id === activeModelId ? ' active' : '');
        l.appendChild(el('span', 'tw', m.id === activeModelId ? '●' : '·'));
        l.appendChild(el('span', 'lbl', m.name || m.id));
        tree.appendChild(l);
      });
    }
    shell.appendChild(tree);

    // 中：工作区（当前选中对象的表单）
    const ws = el('div', 'ml-ws');
    const sel = st.sel;
    if (!sel) {
      ws.appendChild(el('div', 'crumb', '未选中'));
      ws.appendChild(el('h3', null, '在左侧选一个模型或供应商'));
      ws.appendChild(el('p', 'ml-hint', '选中即在这里编辑，不弹窗；「上游模型发现」在右栏常驻。'));
    } else if (sel.kind === 'model') {
      const m = modelsCache.filter(function (x) { return x.id === sel.id; })[0];
      if (m) mlStudioModelWorkspace(ws, m, st);
      else { st.sel = { kind: 'prov', id: (providersCache[0] || {}).id || '' }; }
    } else {
      const p = findProvider(sel.id);
      if (p) mlStudioProviderWorkspace(ws, p, st);
      else {
        st.sel = { kind: 'model', id: (modelsCache[0] || {}).id || '' };
        ws.appendChild(el('div', 'crumb', '供应商已不存在'));
        ws.appendChild(el('h3', null, '已跳转到第一个模型'));
      }
    }
    shell.appendChild(ws);

    // 右：上下文
    shell.appendChild(mlStudioContext(st));
    host.appendChild(shell);
    qIn.addEventListener('input', function () {
      st.q = qIn.value;
      renderModelLayouts();
      const next = host.querySelector('.ml-tree input');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
  }

  function mlStudioModelWorkspace(ws, m, st) {
    const p = m.provider_id ? findProvider(m.provider_id) : null;
    ws.appendChild(el('div', 'crumb', '模型库 / ' + (p ? (p.name || p.id) : '未归属') + ' / ' + (m.name || m.id)));
    const ttl = el('div', 'ml-bar');
    ttl.appendChild(el('h3', null, m.name || m.id));
    if (m.id === activeModelId) ttl.appendChild(el('span', 'ml-badge cur', '当前生效'));
    if (p && p.disabled) ttl.appendChild(el('span', 'ml-badge warn', '供应商已停用'));
    ws.appendChild(ttl);

    const s1 = el('div', 'ml-section');
    s1.appendChild(el('h4', null, '标识'));
    const form = mlModelForm(m, { hideConnection: true });
    s1.appendChild(form.node);
    ws.appendChild(s1);

    const foot = el('div', 'ml-foot');
    const note = el('span', 'ml-note');
    const applyBtn = button(m.id === activeModelId ? '已是当前生效' : '设为当前生效', '', function () { mlApplyModel(m.id); });
    applyBtn.className = 'ml-btn';
    applyBtn.disabled = m.id === activeModelId;
    const delBtn = button('删除模型', 'danger', function () {
      mlAskDelete(delBtn, m.name || m.id, function () {
        return mlDeleteModel(m.id, m.name || m.id).then(function () {
          st.sel = { kind: 'prov', id: m.provider_id || '' };
        });
      });
    });
    delBtn.className = 'ml-btn danger';
    const saveBtn = button('保存修改', 'primary', function () {
      const body = form.read();
      mlNote(note, null, '保存中…');
      mlSaveModel(body, null, function (msg) { mlNote(note, false, msg); }).then(function (ok) {
        if (!ok) return;
        if (body.id !== m.id) st.sel = { kind: 'model', id: body.id };
        mlNote(note, true, '已保存');
      });
    });
    saveBtn.className = 'ml-btn primary';
    foot.appendChild(note);
    foot.appendChild(el('span', 'ml-sp'));
    foot.appendChild(applyBtn);
    foot.appendChild(delBtn);
    foot.appendChild(saveBtn);
    ws.appendChild(foot);
  }

  function mlStudioProviderWorkspace(ws, p, st) {
    ws.appendChild(el('div', 'crumb', '模型库 / 供应商 / ' + (p.name || p.id)));
    const ttl = el('div', 'ml-bar');
    ttl.appendChild(el('h3', null, p.name || p.id));
    ttl.appendChild(el('span', 'ml-badge ' + (p.disabled ? 'warn' : 'ok'), p.disabled ? '已停用' : '已启用'));
    ttl.appendChild(el('span', 'ml-badge info', modelsOfProvider(p.id).length + ' 个模型'));
    ws.appendChild(ttl);

    const s1 = el('div', 'ml-section');
    s1.appendChild(el('h4', null, '连接配置'));
    const form = mlProviderForm(p);
    s1.appendChild(form.node);
    ws.appendChild(s1);

    // 其下模型：工作区内的小表，点行即切换选中（不弹窗）。
    const list = modelsOfProvider(p.id);
    const s2 = el('div', 'ml-section');
    s2.appendChild(el('h4', null, '其下模型 · ' + list.length + ' 个（共用上面的地址与密钥）'));
    const tbl = el('table', 'ml-rows');
    const thead = el('thead');
    const hr = el('tr');
    ['名称', '模型 id', '上下文', 'RPM', ''].forEach(function (h) { hr.appendChild(el('th', null, h)); });
    thead.appendChild(hr);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    if (!list.length) {
      const tr = el('tr');
      const td = el('td', null, '该供应商下暂无模型 —— 用左上「＋ 模型」，只需填模型 id。');
      td.colSpan = 5;
      td.style.color = 'var(--text-dim)';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    list.forEach(function (m) {
      const tr = el('tr', m.id === activeModelId ? '' : '');
      if (m.id === activeModelId) tr.style.background = 'var(--accent-dim)';
      tr.appendChild(el('td', null, m.name || m.id));
      tr.appendChild(el('td', null, m.id));
      tr.appendChild(el('td', null, fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out)));
      tr.appendChild(el('td', null, m.rpm > 0 ? String(m.rpm) : '—'));
      const td = el('td');
      const b = button('编辑', 'sm', function () { st.sel = { kind: 'model', id: m.id }; renderModelLayouts(); });
      b.className = 'ml-btn sm';
      td.appendChild(b);
      tr.appendChild(td);
      tr.addEventListener('click', function () { st.sel = { kind: 'model', id: m.id }; renderModelLayouts(); });
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    s2.appendChild(tbl);
    ws.appendChild(s2);

    const foot = el('div', 'ml-foot');
    const note = el('span', 'ml-note');
    const testBtn = button('测试连接', '', function () {
      mlNote(note, null, '测试中…');
      mlApi('/api/models/discover', { provider_id: p.id }).then(function (d) {
        if (d.ok) mlNote(note, true, '连接正常，上游 ' + (d.models || []).length + ' 个模型');
        else mlNote(note, false, '失败：' + (d.error || '未知错误'));
      });
    });
    testBtn.className = 'ml-btn';
    const delBtn = button('删除供应商', 'danger', function () {
      mlAskDelete(delBtn, p.name || p.id, function () {
        return mlDeleteProvider(p).then(function () { st.sel = { kind: 'model', id: (modelsCache[0] || {}).id || '' }; });
      });
    });
    delBtn.className = 'ml-btn danger';
    const saveBtn = button('保存', 'primary', function () {
      const body = form.read();
      mlNote(note, null, '保存中…');
      mlSaveProvider(body).then(function (ok) { mlNote(note, ok, ok ? '已保存' : '保存失败'); });
    });
    saveBtn.className = 'ml-btn primary';
    foot.appendChild(note);
    foot.appendChild(el('span', 'ml-sp'));
    foot.appendChild(testBtn);
    foot.appendChild(delBtn);
    foot.appendChild(saveBtn);
    ws.appendChild(foot);
  }

  function mlStudioContext(st) {
    const box = el('div', 'ml-ctx');
    const sel = st.sel;
    function kv(k, v) {
      const r = el('div', 'ml-kv');
      r.appendChild(el('span', 'k', k));
      r.appendChild(el('span', 'v', v));
      return r;
    }
    if (sel && sel.kind === 'model') {
      const m = modelsCache.filter(function (x) { return x.id === sel.id; })[0];
      if (m) {
        const p = m.provider_id ? findProvider(m.provider_id) : null;
        const sec = el('div', 'sec');
        sec.appendChild(el('h5', null, '模型摘要'));
        sec.appendChild(kv('上下文', fmtCtx(m.ctx_in) + ' / ' + fmtCtx(m.ctx_out)));
        sec.appendChild(kv('RPM', m.rpm > 0 ? m.rpm + ' /min' : '不限'));
        sec.appendChild(kv('图片', m.vision === true ? '支持' : (m.vision === false ? '不支持' : '未声明')));
        sec.appendChild(kv('视频', m.video === true ? '支持' : (m.video === false ? '不支持' : '未声明')));
        box.appendChild(sec);
        if (p) {
          const s2 = el('div', 'sec');
          s2.appendChild(el('h5', null, '同供应商其他模型'));
          const sib = modelsOfProvider(p.id).filter(function (x) { return x.id !== m.id; });
          if (!sib.length) s2.appendChild(el('p', 'ml-hint', '仅此一个模型。'));
          sib.forEach(function (x) {
            const b = button('', '', function () { st.sel = { kind: 'model', id: x.id }; renderModelLayouts(); });
            b.className = 'ml-mini';
            b.appendChild(el('span', 'nm', x.name || x.id));
            if (x.id === activeModelId) b.appendChild(el('span', 'ml-badge cur', '当前'));
            const act = button('切', 'sm', function (e) { e.stopPropagation(); mlApplyModel(x.id); });
            act.className = 'ml-btn sm';
            b.appendChild(act);
            s2.appendChild(b);
          });
          box.appendChild(s2);
        }
      }
    } else if (sel && sel.kind === 'prov') {
      const p = findProvider(sel.id);
      if (p) {
        const sec = el('div', 'sec');
        sec.appendChild(el('h5', null, '上游模型发现'));
        sec.appendChild(mlDiscoverPanel(p.id));
        box.appendChild(sec);
      }
    }
    const g = el('div', 'sec');
    g.appendChild(el('h5', null, '全局'));
    g.appendChild(kv('模型', String(modelsCache.length)));
    g.appendChild(kv('供应商', String(providersCache.length)));
    g.appendChild(kv('已停用', String(providersCache.filter(function (x) { return x.disabled; }).length)));
    g.appendChild(kv('有限速', String(modelsCache.filter(function (m) { return m.rpm > 0; }).length)));
    box.appendChild(g);
    return box;
  }

  // 供应商表单：A 的抽屉、B 的检视、C 的工作台共用同一份。
  // key_touched 只在用户真的动过明文框时为真 —— 列表是脱敏视图，
  // 明文框空只说明回显受限，绝不能被当成「用户清空了密钥」。
  function mlProviderForm(p) {
    const grid = el('div', 'ml-grid2');
    const nameIn = mkInput('text', p ? p.name : '', '如 硅基流动');
    nameIn.className = 'ml-inp';
    const urlIn = mkInput('text', p ? p.base_url : '', 'https://api.example.com/v1');
    urlIn.className = 'ml-inp';
    const protoSel = el('select', 'ml-sel');
    ['openai', 'anthropic'].forEach(function (v) {
      const o = el('option', null, v === 'anthropic' ? 'Anthropic' : 'OpenAI');
      o.value = v;
      protoSel.appendChild(o);
    });
    protoSel.value = (p && p.protocol) || 'openai';
    grid.appendChild(mlBox('名称', nameIn));
    grid.appendChild(mlBox('Base URL', urlIn));
    grid.appendChild(mlBox('兼容协议', protoSel));

    let src = (p && p.key_source === 'plain') ? 'plain' : 'env';
    const seg = el('span', 'ml-seg');
    const envBtn = button('环境变量', '', function () { src = 'env'; apply(); });
    const plainBtn = button('明文密钥', '', function () { src = 'plain'; apply(); });
    seg.appendChild(envBtn);
    seg.appendChild(plainBtn);
    const envIn = mkInput('text', (p && p.key_source === 'env' ? p.key_name : '') || '', '变量名，如 SILICONFLOW_API_KEY');
    envIn.className = 'ml-inp';
    const plainIn = mkInput('password', (p && p.key_source === 'plain' ? p.key_plain : '') || '',
      (p && p.key_set && p.key_source !== 'plain') ? '已保存（留空保持不变）' : 'sk-… 或 ${VAR}');
    plainIn.className = 'ml-inp';
    const eye = button('👁', 'sm', function () {
      const show = plainIn.type === 'password';
      plainIn.type = show ? 'text' : 'password';
      eye.textContent = show ? '🙈' : '👁';
    });
    eye.className = 'ml-btn sm';
    let touched = false;
    plainIn.addEventListener('input', function () { touched = true; apply(); });
    function apply() {
      envBtn.classList.toggle('on', src === 'env');
      plainBtn.classList.toggle('on', src === 'plain');
      envIn.style.display = src === 'env' ? '' : 'none';
      plainIn.style.display = src === 'plain' ? '' : 'none';
      eye.style.display = (src === 'plain' && plainIn.value) ? '' : 'none';
    }
    envIn.addEventListener('input', function () { touched = true; });
    apply();
    const keyRow = el('div');
    keyRow.style.cssText = 'display:flex;gap:8px';
    keyRow.appendChild(seg);
    keyRow.appendChild(envIn);
    keyRow.appendChild(plainIn);
    keyRow.appendChild(eye);
    grid.appendChild(mlBox('密钥（环境变量档：配置文件只存变量名）', keyRow, true));

    const disWrap = el('label', 'ml-fbox wide');
    disWrap.style.cssText = 'flex-direction:row;align-items:center;gap:8px';
    const disCb = document.createElement('input');
    disCb.type = 'checkbox';
    disCb.checked = !!(p && p.disabled);
    disWrap.appendChild(disCb);
    disWrap.appendChild(el('span', null, '停用该供应商（其下模型不可选用，配置保留）'));
    grid.appendChild(disWrap);

    function read() {
      return {
        id: p ? p.id : newProviderId(nameIn.value.trim()),
        name: nameIn.value.trim(),
        base_url: urlIn.value.trim(),
        protocol: protoSel.value,
        key_source: src,
        key_name: src === 'env' ? envIn.value.trim() : '',
        key_value: src === 'plain' ? plainIn.value : '',
        key_touched: touched,
        disabled: disCb.checked
      };
    }
    return { node: grid, read: read };
  }
  function mlSaveProvider(body) {
    if (!body.name) { showBanner('名称不能为空', 'error'); return Promise.resolve(false); }
    if (!body.base_url) { showBanner('Base URL 不能为空', 'error'); return Promise.resolve(false); }
    return mlApi('/api/providers/save', body).then(function (d) {
      if (!d.ok) {
        showBanner('保存失败：' + (d.error || '未知错误'), 'error');
        return false;
      }
      showBanner('供应商已保存' + (d.hot ? '，当前生效模型已改用新配置' : ''), 'info');
      return refreshModelViews().then(function () { return true; });
    });
  }
  function mlOpenProviderDialog(p) {
    const mask = el('div', 'ml-mask ml-modal-mask');
    const modal = el('div', 'ml-modal');
    modal.style.width = '560px';
    mask.appendChild(modal);
    document.body.appendChild(mask);
    const head = el('header');
    head.appendChild(el('h2', null, p ? '编辑供应商' : '新建供应商'));
    const x = button('✕', 'x', close);
    x.className = 'ml-x';
    head.appendChild(x);
    modal.appendChild(head);
    const body = el('div', 'body');
    const form = mlProviderForm(p);
    body.appendChild(form.node);
    modal.appendChild(body);
    const foot = el('footer');
    const note = el('span', 'ml-note');
    const cancel = button('取消', '', close);
    cancel.className = 'ml-btn';
    const save = button('保存供应商', 'primary', function () {
      save.disabled = true;
      mlNote(note, null, '保存中…');
      mlSaveProvider(form.read()).then(function (ok) {
        if (ok) close();
        else { mlNote(note, false, '保存失败'); save.disabled = false; }
      });
    });
    save.className = 'ml-btn primary';
    foot.appendChild(note);
    foot.appendChild(el('span', 'ml-sp'));
    foot.appendChild(cancel);
    foot.appendChild(save);
    modal.appendChild(foot);
    function close() { mask.remove(); }
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    requestAnimationFrame(function () { mask.classList.add('on'); });
  }

  // 供应商抽屉：表格布局用的「左列供应商 / 右列详情」形态。
  function mlOpenProviderDrawer() {
    const mask = el('div', 'ml-mask');
    const drawer = el('aside', 'ml-drawer');
    mask.appendChild(drawer);
    document.body.appendChild(mask);
    let selected = (providersCache[0] || {}).id || null;

    function close() {
      mask.remove();
      drawer.remove();
    }
    function render() {
      drawer.innerHTML = '';
      const head = el('header');
      head.appendChild(el('h2', null, '供应商管理'));
      const x = button('✕', 'x', close);
      x.className = 'ml-x';
      head.appendChild(x);
      drawer.appendChild(head);
      const body = el('div', 'body');

      const tabs = el('div', 'ml-bar');
      providersCache.forEach(function (p) {
        const b = button((p.name || p.id) + ' · ' + modelsOfProvider(p.id).length, '', function () {
          selected = p.id;
          render();
        });
        b.className = 'ml-btn sm' + (selected === p.id ? ' primary' : '');
        tabs.appendChild(b);
      });
      const addT = button('＋ 新增', 'sm', function () { close(); mlOpenProviderDialog(null); });
      addT.className = 'ml-btn sm';
      tabs.appendChild(addT);
      body.appendChild(tabs);

      const p = selected ? findProvider(selected) : null;
      if (!p) {
        body.appendChild(el('p', 'ml-hint', '还没有供应商：先建一个（填名称 / Base URL / 密钥），之后在同一供应商下添加模型只需填模型 id。'));
        body.appendChild(mlBtn('＋ 新建供应商', 'primary', function () { close(); mlOpenProviderDialog(null); }));
      } else {
        const form = mlProviderForm(p);
        body.appendChild(form.node);
        const foot = el('div', 'ml-foot');
        const note = el('span', 'ml-note');
        const testBtn = button('测试连接', '', function () {
          mlNote(note, null, '测试中…');
          mlApi('/api/models/discover', { provider_id: p.id }).then(function (d) {
            if (d.ok) mlNote(note, true, '连接正常，上游 ' + (d.models || []).length + ' 个模型可用');
            else mlNote(note, false, '失败：' + (d.error || '未知错误'));
          });
        });
        testBtn.className = 'ml-btn';
        const saveBtn = button('保存供应商', 'primary', function () {
          saveBtn.disabled = true;
          mlNote(note, null, '保存中…');
          mlSaveProvider(form.read()).then(function (ok) {
            saveBtn.disabled = false;
            mlNote(note, ok, ok ? '已保存' : '保存失败');
            if (ok) render();
          });
        });
        saveBtn.className = 'ml-btn primary';
        const delBtn = button('删除', 'danger', function () {
          mlAskDelete(delBtn, p.name || p.id, function () {
            return mlDeleteProvider(p).then(function () {
              selected = (providersCache[0] || {}).id || null;
              render();
            });
          });
        });
        delBtn.className = 'ml-btn danger';
        foot.appendChild(note);
        foot.appendChild(el('span', 'ml-sp'));
        foot.appendChild(testBtn);
        foot.appendChild(delBtn);
        foot.appendChild(saveBtn);
        body.appendChild(foot);

        const list = modelsOfProvider(p.id);
        const sec = el('div', 'ml-section');
        const head2 = el('div', 'ml-bar');
        head2.appendChild(el('b', null, '其下模型 · ' + list.length));
        head2.appendChild(el('span', 'ml-sp'));
        head2.appendChild(mlBtn('获取模型列表', 'sm', function () { close(); mlOpenDiscoverDialog(p.id); }));
        head2.appendChild(mlBtn('＋ 添加模型', 'sm primary', function () { close(); mlOpenModelDialog(null, p.id); }));
        sec.appendChild(head2);
        list.forEach(function (m) {
          const row = el('div', 'ml-bar');
          row.style.borderBottom = '1px solid var(--border)';
          row.style.padding = '7px 0';
          const nm = el('div', 'ml-name');
          nm.appendChild(el('b', null, m.name || m.id));
          if (m.id === activeModelId) nm.appendChild(el('span', 'ml-badge cur', '当前'));
          row.appendChild(nm);
          const idEl = el('span', 'ml-hint', m.id);
          idEl.style.flex = '1';
          row.appendChild(idEl);
          row.appendChild(mlBtn('编辑', 'sm ghost', function () { close(); mlOpenModelDialog(m); }));
          sec.appendChild(row);
        });
        if (!list.length) sec.appendChild(el('p', 'ml-hint', '该供应商下暂无模型。'));
        body.appendChild(sec);
      }
      drawer.appendChild(body);
    }
    render();
    mask.addEventListener('click', close);
    requestAnimationFrame(function () {
      mask.classList.add('on');
      drawer.classList.add('on');
    });
  }

  // ---------- 布局总入口 ----------
  // renderModelLayouts() 调它：模型库每次变更（增删改 / 切生效）后，
  // 三套布局与经典视图都从这里重绘 —— 一个出口，不给任何一屏留「漏刷新的藏身处」。
  function renderModelLayouts() {
    const host = mlHost();
    const section = mlSections();
    if (!host || !section) return;
    if (mlLayout === 'classic') {
      section.classList.remove('ml-alt-active');
      host.innerHTML = '';
      return;
    }
    section.classList.add('ml-alt-active');
    host.innerHTML = '';
    if (mlLayout === 'table') mlRenderTable(host);
    else if (mlLayout === 'cards') mlRenderCards(host);
    else if (mlLayout === 'studio') mlRenderStudio(host);
  }
  // 切布局时清掉挂在 body 上的弹层/抽屉/确认条：那些节点属于**旧布局**的交互，
  // 重绘不会碰它们（它们不在挂载点里），留着就是一层盖在页面上、再也关不掉的幽灵遮罩。
  // 按选择器清而不是记引用：记引用要记得住每一条创建路径，漏一条就漏一个遮罩。
  function closeStaleMlLayers() {
    document.querySelectorAll('body > .ml-mask, body > .ml-drawer, body > .ml-pop').forEach(function (n) { n.remove(); });
  }

  function applyModelLayout(id) {
    if (!ML_LAYOUTS.some(function (l) { return l.id === id; })) return;
    mlLayout = id;
    try { localStorage.setItem(ML_LAYOUT_KEY, id); } catch (e) { /* 隐私模式：忽略 */ }
    document.querySelectorAll('#models-layouts-bar .models-layout').forEach(function (b) {
      b.classList.toggle('active', b.dataset.layout === id);
    });
    closeStaleMlLayers();
    // 经典布局在下面，先把它自己的数据拉齐（列表可能还是旧的缓存）
    if (id === 'classic') loadModelViews();
    else renderModelLayouts();
  }

  /* ---------- 栏 3：模型详情 / 编辑器 ---------- */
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

    var form = el('div', 'd-form');
    var nameIn = mkInput('text', m.name || '', '界面显示的名称');
    var idIn = mkInput('text', m.id || '', '如 gpt-4o');
    form.appendChild(field('显示名称', nameIn));
    form.appendChild(field('模型 id', idIn));

    var ctxIn = buildCtxPicker(m.ctx_in, CTX_PRESETS_IN, 262144);
    var ctxOut = buildCtxPicker(m.ctx_out, CTX_PRESETS_OUT, 131072);
    var pair = el('div', 'ctx-pair');
    pair.appendChild(field('上下文 · 输入', ctxIn.node));
    pair.appendChild(field('上下文 · 输出', ctxOut.node));
    form.appendChild(pair);

    var vision = buildCapSeg('vision', m.vision);
    var video = buildCapSeg('video', m.video);
    form.appendChild(field('图片能力', vision.node));
    form.appendChild(field('视频能力', video.node));

    var rpmIn = mkInput('number', m.rpm > 0 ? String(m.rpm) : '', '留空或 0 = 不限制');
    form.appendChild(field('每分钟请求上限（RPM）', rpmIn));

    // 密钥可改：挂供应商时改的是供应商共享密钥（作用于其下所有模型），
    // 未归属时改的是本条目自己的密钥。
    var keyCtl = buildKeyControl(prov || m);
    form.appendChild(field(
      prov ? ('API Key / 环境变量（供应商「' + (prov.name || prov.id) + '」共享，修改影响其下所有模型）')
           : 'API Key / 环境变量（写在本模型条目上）',
      keyCtl.node, true));

    var box2 = $('#m-detail');
    box2.appendChild(form);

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
      var body = collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl);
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
      var body = collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl);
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
  function collectModelForm(m, nameIn, idIn, ctxIn, ctxOut, vision, video, rpmIn, keyCtl) {
    var id = idIn.value.trim();
    var body = {
      name: nameIn.value.trim(),
      id: id,
      model: id,
      ctx_in: ctxIn.value(),
      ctx_out: ctxOut.value(),
      rpm: Math.max(0, parseInt(rpmIn.value, 10) || 0)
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

    var form = el('div', 'd-form');
    var provSelEl = el('select');
    var optNew = el('option', null, '＋ 新建供应商（在本表单填地址与密钥）');
    optNew.value = '';
    provSelEl.appendChild(optNew);
    providersCache.forEach(function (p) {
      var o = el('option', null, (p.name || p.id) + (p.disabled ? '（已停用）' : ''));
      o.value = p.id;
      provSelEl.appendChild(o);
    });
    if (presetProviderId && findProvider(presetProviderId)) provSelEl.value = presetProviderId;
    form.appendChild(field('归属供应商', provSelEl));

    var inherit = el('div', 'me-inherit hidden');
    form.appendChild(inherit);

    var nameIn = mkInput('text', '', '界面显示的名称');
    form.appendChild(field('显示名称', nameIn));

    var idRow = el('div', 'key-row');
    var idIn = mkInput('text', '', '如 gpt-4o / claude-sonnet-4');
    idRow.appendChild(idIn);
    idRow.appendChild(button('获取模型列表', 'btn ghost', function () { discoverForNew(); }));
    form.appendChild(field('模型 id', idRow, true));

    var urlIn = mkInput('text', '', 'https://api.openai.com/v1');
    var urlField = field('请求地址', urlIn, true);
    form.appendChild(urlField);
    var protoSel = el('select');
    ['openai', 'anthropic'].forEach(function (v) {
      var o = el('option', null, v === 'anthropic' ? 'Anthropic' : 'OpenAI');
      o.value = v;
      protoSel.appendChild(o);
    });
    var protoField = field('兼容协议', protoSel);
    form.appendChild(protoField);

    var keyCtl = buildKeyControl(null);
    var keyField = field('密钥', keyCtl.node, true);
    form.appendChild(keyField);

    var ctxIn = buildCtxPicker(262144, CTX_PRESETS_IN, 262144);
    var ctxOut = buildCtxPicker(131072, CTX_PRESETS_OUT, 131072);
    var pair = el('div', 'ctx-pair');
    pair.appendChild(field('上下文 · 输入', ctxIn.node));
    pair.appendChild(field('上下文 · 输出', ctxOut.node));
    form.appendChild(pair);

    var vision = buildCapSeg('vision', null);
    var video = buildCapSeg('video', null);
    form.appendChild(field('图片能力', vision.node));
    form.appendChild(field('视频能力', video.node));
    var rpmIn = mkInput('number', '', '留空 = 不限制');
    form.appendChild(field('每分钟请求上限（RPM）', rpmIn));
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
      var q = discFilter.value.trim().toLowerCase();
      var shown = discItems.filter(function (m) {
        return !q || m.id.toLowerCase().indexOf(q) >= 0 || (m.name || '').toLowerCase().indexOf(q) >= 0;
      });
      discListEl.innerHTML = '';
      if (!shown.length) {
        discListEl.appendChild(el('div', 'disc-empty', discItems.length ? '没有匹配的模型' : '没有可添加的模型'));
        discSync();
        return;
      }
      shown.forEach(function (m) {
        var row = el('label', 'disc-item' + (m.in_library ? ' added' : ''));
        var cb = mkInput('checkbox');
        cb.checked = !!discPick[m.id];
        cb.disabled = !!m.in_library;
        cb.addEventListener('change', function () {
          if (cb.checked) discPick[m.id] = true; else delete discPick[m.id];
          discSync();
        });
        row.appendChild(cb);
        row.appendChild(el('span', 'disc-id', m.id));
        if (m.name && m.name !== m.id) row.appendChild(el('span', 'disc-name', m.name));
        if (m.in_library) row.appendChild(el('span', 'disc-badge', '已在库'));
        discListEl.appendChild(row);
      });
      discSync();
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
          discListEl.innerHTML = '';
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
      isNew ? '连接信息只维护这一份，其下模型只填 id' : (p.base_url + (p.disabled ? ' · 已停用' : '')));

    var form = el('div', 'd-form');
    var nameIn = mkInput('text', p ? p.name : '', '如 上海模型实验室 / SiliconFlow');
    var urlIn = mkInput('text', p ? p.base_url : '', 'https://api.example.com/v1');
    var protoSel = el('select');
    ['openai', 'anthropic'].forEach(function (v) {
      var o = el('option', null, v === 'anthropic' ? 'Anthropic' : 'OpenAI');
      o.value = v;
      protoSel.appendChild(o);
    });
    protoSel.value = (p && p.protocol === 'anthropic') ? 'anthropic' : 'openai';
    var keyCtl = buildKeyControl(p);

    form.appendChild(field('名称', nameIn));
    form.appendChild(field('兼容协议', protoSel));
    form.appendChild(field('Base URL', urlIn, true));
    form.appendChild(field('密钥', keyCtl.node, true));
    var disWrap = el('label', 'f-field wide');
    var dis = mkInput('checkbox');
    dis.checked = !!(p && p.disabled);
    var disLabel = el('span');
    disLabel.style.cssText = 'display:flex;align-items:center;gap:8px;font-weight:400';
    disLabel.appendChild(dis);
    disLabel.appendChild(el('span', null, '停用该供应商（其下模型不可选用，配置保留）'));
    disWrap.appendChild(disLabel);
    form.appendChild(disWrap);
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
      var renderDisc = function () {
        var q = discFilter.value.trim().toLowerCase();
        var shown = discItems.filter(function (m) {
          return !q || m.id.toLowerCase().indexOf(q) >= 0 || (m.name || '').toLowerCase().indexOf(q) >= 0;
        });
        discListEl.innerHTML = '';
        if (!shown.length) {
          discListEl.appendChild(el('div', 'disc-empty', discItems.length ? '没有匹配的模型' : '没有可添加的模型'));
          sync(); return;
        }
        shown.forEach(function (m) {
          var row = el('label', 'disc-item' + (m.in_library ? ' added' : ''));
          var cb = mkInput('checkbox');
          cb.checked = !!discPick[m.id];
          cb.disabled = !!m.in_library;
          cb.addEventListener('change', function () {
            if (cb.checked) discPick[m.id] = true; else delete discPick[m.id];
            sync();
          });
          row.appendChild(cb);
          row.appendChild(el('span', 'disc-id', m.id));
          if (m.name && m.name !== m.id) row.appendChild(el('span', 'disc-name', m.name));
          if (m.in_library) row.appendChild(el('span', 'disc-badge', '已在库'));
          discListEl.appendChild(row);
        });
        sync();
      };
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
            discListEl.innerHTML = '';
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
        disabled: dis.checked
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
  // 模型管理布局切换：表格 / 看板 / 工作台 / 经典。
  // 首次进入先把 .active 打在持久化的那一档上，别让切换条显示「经典」
  // 而实际渲染的是表格 —— 那是两套视图对不上的状态。
  document.querySelectorAll('#models-layouts-bar .models-layout').forEach(function (b) {
    b.classList.toggle('active', b.dataset.layout === mlLayout);
    b.addEventListener('click', function () { applyModelLayout(b.dataset.layout); });
  });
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
  // 「模型」导航项 → 模型管理页（三栏）。data-page 的通用绑定不覆盖它
  // （这个 nav-item 没有 data-page），页面切换与高亮在这里自己做一遍。
  $('#nav-models').addEventListener('click', function () {
    settingsOverlay.querySelectorAll('.nav-item').forEach(function (n) { n.classList.remove('active'); });
    this.classList.add('active');
    settingsOverlay.querySelectorAll('.settings-page').forEach(function (p) {
      p.classList.toggle('active', p.id === 'page-models');
    });
    loadModelViews();
  });

  /* ══════════════════════════════════════════════════════════════════
     移动端壳层
     ══════════════════════════════════════════════════════════════════

     为什么整块追加在文件末尾、而不是改上面的既有函数：
       web/test/render_md.test.js 里有针对 ui.js **源码文本**的断言，其中
       至少一条是**顺序断言**（indexOf(head.appendChild(add)) 必须早于
       indexOf(head.appendChild(dots))）。移动既有代码的位置就可能把它弄红，
       而项目纪律是「纯重构：任何一个原有测试变红立即回滚」。追加在末尾
       改动面最小 —— 上面一行都不动。

     职责边界：**布局切换全部交给 CSS**（app.css 的移动端断点块），这里只做
     CSS 做不到的三件事：
       1. 抽屉开合（要改 body 的类名，纯 CSS 无法响应点击）
       2. 断点切换时清掉上一侧留下的内联状态
       3. 上下文占用条（桌面是 #ctx-fill，移动端是 #m-ctx-fill，两个都要更新）

     断点条件必须与 app.css **逐字一致**，否则会出现「CSS 已切移动端但 JS
     仍按桌面处理」的错位。改一处记得改另一处。 */
  (function mobileShell() {
    // 与 app.css 的 @media (max-width: 820px), (max-height: 520px) 对齐
    const MQ = '(max-width: 820px), (max-height: 520px)';
    const mq = window.matchMedia ? window.matchMedia(MQ) : null;

    const scrim = document.getElementById('m-scrim');
    const btnSessions = document.getElementById('m-sessions');
    const btnSettings = document.getElementById('m-settings');
    const openSettingsBtn = document.getElementById('open-settings');
    const sidebar = document.getElementById('sidebar');

    function isMobile() { return mq ? mq.matches : false; }

    function openDrawer() {
      document.body.classList.add('m-drawer-open');
      // 抽屉内的卡片逐项延迟入场；--i 由顺序决定（app.css 里读它）
      if (sidebar) {
        const kids = Array.prototype.filter.call(
          sidebar.children,
          function (el) { return el.matches('.sidebar-card, .sidebar-footer, .sidebar-sep'); }
        );
        kids.forEach(function (el, i) { el.style.setProperty('--i', String(i)); });
      }
    }
    function closeDrawer() { document.body.classList.remove('m-drawer-open'); }
    function toggleDrawer() {
      if (document.body.classList.contains('m-drawer-open')) closeDrawer();
      else openDrawer();
    }

    if (scrim) scrim.addEventListener('click', closeDrawer);
    if (btnSessions) btnSessions.addEventListener('click', toggleDrawer);
    // 右上角「设置」转成一次对既有按钮的 click —— 设置的打开/关闭/记忆
    // 全部由 openSettingsBtn 的既有逻辑负责，这里不复制一份，避免两套真相。
    if (btnSettings && openSettingsBtn) {
      btnSettings.addEventListener('click', function () {
        closeDrawer();
        openSettingsBtn.click();
      });
    }

    // 选完会话就收起抽屉：手机上不点遮罩的话，抽屉会一直盖着对话。
    // 用捕获阶段挂在 #sidebar 上，这样无论会话项由谁渲染都拦得住，
    // 不必去改 renderSessions。
    if (sidebar) {
      sidebar.addEventListener('click', function (e) {
        if (!isMobile()) return;
        if (e.target.closest('.session-item, .new-chat-btn')) closeDrawer();
      }, true);
    }

    /* 上下文占用：桌面 #ctx-fill 与移动 #m-ctx-fill 一起更新。
       renderCtxUsage() 只认得前者（它要算 warn/danger/compressed 三种态，
       规则在那边），所以这里只在渲染**之后**把结果镜像过去，
       不重算一遍 —— 重算就会出现第二个判定真相。 */
    const ctxFill = document.getElementById('m-ctx-fill');
    const ctxBar = document.getElementById('m-ctx');
    function mirrorCtx() {
      const src = document.getElementById('ctx-fill');
      const meter = document.getElementById('ctx-meter');
      if (!ctxFill || !src) return;
      ctxFill.style.width = src.style.width;
      if (ctxBar && meter) {
        ctxBar.classList.toggle('warn', meter.classList.contains('warn'));
        ctxBar.classList.toggle('danger', meter.classList.contains('danger'));
      }
    }
    if (ctxFill) {
      const src = document.getElementById('ctx-fill');
      if (src && window.MutationObserver) {
        new MutationObserver(mirrorCtx).observe(src, {
          attributes: true, attributeFilter: ['style', 'class']
        });
      }
    }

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
      if (!isMobile()) return;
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
    function resetForBreakpoint(mobile) {
      if (mobile) {
        // 内联宽度由 CSS 的 86vw/max-width 接管
        if (sidebar) sidebar.style.width = '';
        syncViewport();
      } else {
        closeDrawer();
        m3Show('prov');
        if (sidebar) { sidebar.style.width = ''; sidebar.style.transform = ''; }
        document.querySelectorAll('.popup:not(.hidden)').forEach(function (p) {
          p.classList.add('hidden');
        });
        // 桌面不读 --app-h，留着就是个没人用的内联值；清掉避免调试时误导
        document.documentElement.style.removeProperty('--app-h');
      }
      mirrorCtx();
    }
    if (mq) {
      if (mq.addEventListener) mq.addEventListener('change', function (e) { resetForBreakpoint(e.matches); });
      else if (mq.addListener) mq.addListener(function (e) { resetForBreakpoint(e.matches); });
    }

    // 抽屉开着时按 Esc 关掉（桌面无此行为）
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isMobile()) closeDrawer();
    });

    mirrorCtx();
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
        id: sessionID, root, activeRoot: workspaceRoot, sessions: sessionsCache, empty,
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
    api, fmtTokens, ctxRow, ctxCompressBox, loadSession, toolPhrase, goApproval,
    rewind: rewindFromWorkbench,
    requestContext: function () { wsSend({ type: 'context', session_id: sessionID }); },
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
    clearSlash: function () { if (input.value === '/') setInputValue(''); },
    fillPrompt: function (prompt) {
      setInputValue(prompt);
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.defaultPrevented || e.isComposing || e.altKey) return;
    if (!settingsOverlay.classList.contains('hidden') || $('.overlay:not(.hidden)') || $('dialog[open]')) return;
    if (e.key.toLowerCase() === 'k') {
      e.preventDefault();
      workbench.openPalette(false);
    } else if (e.key === '\\') {
      e.preventDefault();
      workbench.toggleInspector();
    }
  });
  queueWorkbenchView();
})();
