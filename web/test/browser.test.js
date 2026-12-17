// node web/test/browser.test.js [path-to-chromium]
// Serve the embedded files locally and inject fixtures only into the test response.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const os = require('node:os');
const browser = process.argv[2] || (process.platform === 'win32'
  ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : 'chromium');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-browser-'));
const base = path.join(__dirname, '../dist');

function setup() {
  window.onerror = msg => { document.title = 'FAIL ' + msg; };
  window.onunhandledrejection = e => { document.title = 'FAIL ' + e.reason; };
  window.fetch = () => new Promise(() => {});
  window.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
  };
}

async function exercise() {
  const q = selector => document.querySelector(selector);
  let count = 0;
  function check(value, label) {
    if (!value) throw Error(label);
    count++;
  }
  const sidebar = q('#sidebar');
  check(getComputedStyle(q('#rotate-hint')).display === 'none', 'desktop pane is usable in portrait');
  check(q('.wb-landscape path') && q('.wb-brand > span').textContent === 'CodeForge' && !q('.wb-brand > svg'), 'text-only wordmark and landscape');
  if (innerWidth <= 820) {
    check(!q('#wb-show-nav').hidden, 'compact navigation starts closed');
    q('#wb-show-nav').click();
  }
  const width = sidebar.offsetWidth;
  q('#wb-hide-nav').click();
  check(q('#app').classList.contains('wb-nav-collapsed') && !q('#wb-show-nav').hidden, 'collapse sidebar');
  q('#wb-show-nav').click();
  check(sidebar.offsetWidth === width && document.activeElement === q('#wb-hide-nav'), 'restore sidebar and focus');

  const tabs = q('#wb-inspector-tabs');
  q('#wb-toggle-inspector').click();
  workbench.setContext({ used: 0, budget: 120000, window: 0, percent: 0, messages: 0, total_tokens: 0, model: 'Demo', cache_hit: 0, cache_miss: 0 });
  q('#wb-tab-changes').dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
  check(document.activeElement === q('#wb-tab-context') && tabs.style.getPropertyValue('--tab-offset') === '300%', 'last tab indicator');
  check(q('.wb-context .ctx-compress') && !q('#wb-inspector-content').textContent.includes('占满就自动把早期历史压成摘要'), 'context renders compression without formula note');
  workbench.setContext(null);
  q('#wb-tab-changes').click();
  check(tabs.style.getPropertyValue('--tab-offset') === '0%' && q('#wb-tab-changes').getAttribute('aria-selected') === 'true', 'first tab indicator');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(getComputedStyle(tabs, '::after').transitionDuration === '0s' &&
      getComputedStyle(sidebar).transitionDuration === '0s', 'reduced motion');
  }
  const ins = q('#wb-inspector');
  if (innerWidth >= 1200 && innerHeight >= 521 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    ins.getAnimations().forEach(a => a.finish());
    const minW = ins.offsetWidth;
    check(minW === 280 && q('#wb-inspector-resize')?.getAttribute('aria-valuenow') === '280', 'desktop inspector starts at compact minimum 280px width');
    q('#wb-inspector-resize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    check(ins.offsetWidth === 296, 'desktop inspector can be widened via handle');
    q('#wb-inspector-resize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    check(ins.offsetWidth === 280, 'desktop inspector clamps cleanly back to minimum width');
  }
  q('#wb-close-inspector').click();
  if (innerWidth >= 1200 && innerHeight >= 521 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const mrAnim = ins.getAnimations().find(a => a.transitionProperty === 'margin-right');
    check(mrAnim && getComputedStyle(ins).display === 'flex', 'desktop inspector keeps flex layout while sliding out');
    mrAnim.pause();
    mrAnim.currentTime = 125;
    const midMr = parseFloat(getComputedStyle(ins).marginRight);
    check(midMr < -10 && midMr > -290, 'desktop inspector interpolates margin-right smoothly');
    ins.getAnimations().forEach(a => a.finish());
  }
  if (innerWidth <= 820) {
    sidebar.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    check(!q('#wb-show-nav').hidden, 'compact sidebar closes on Escape');
  }
  const viewBefore = q('#main').classList.contains('wb-empty-view');
  const hero = q('#wb-welcome');
  const heroHidden = hero.hidden;
  q('#main').classList.add('wb-empty-view');
  hero.hidden = false;
  const frame = q('#main').getBoundingClientRect();
  const art = q('.wb-landscape').getBoundingClientRect();
  check(art.width > 0 && art.right <= frame.right && art.left > q('#wb-welcome-title').getBoundingClientRect().right - 24,
    'title clear of landscape');
  const landscape = q('.wb-landscape');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(!landscape.getAnimations({ subtree: true }).length, 'still landscape with reduced motion');
  } else {
    const near = q('.wb-near-ridge path');
    const motion = near.getAnimations()[0];
    check(motion && q('.wb-landscape circle').getAnimations().length, 'ridge and sun animate');
    motion.pause();
    const start = getComputedStyle(near).d;
    motion.currentTime = 2800;
    check(getComputedStyle(near).d !== start, 'ridge changes shape');
    check(landscape.getBoundingClientRect().height === art.height, 'landscape layout stays fixed');
    motion.play();
  }
  check(q('#composer').scrollWidth <= q('#composer').clientWidth, 'composer fits in pane');
  check(getComputedStyle(q('#input')).fontSize === getComputedStyle(q('#input-mirror')).fontSize, 'mirror font');
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches && CSS.supports('transition-behavior: allow-discrete')) {
    hero.getAnimations().forEach(a => a.finish());
    const top = hero.offsetTop;
    hero.style.setProperty('--welcome-top', top + 'px');
    hero.hidden = true;
    check(getComputedStyle(hero).position === 'absolute' && hero.offsetTop === top, 'welcome exits in place');
    const fade = hero.getAnimations().find(a => a.transitionProperty === 'opacity');
    check(fade && getComputedStyle(hero).display !== 'none', 'welcome fades before hiding');
    hero.getAnimations().forEach(a => a.finish());
    check(getComputedStyle(hero).display === 'none', 'welcome hidden after fade');
  }
  hero.hidden = heroHidden;
  q('#main').classList.toggle('wb-empty-view', viewBefore);
  const group = q('#wb-empty-tools');
  const wasHidden = group.hidden;
  group.hidden = false;
  group.style.width = '280px';
  const template = q('.wb-suggestions button');
  check(template.offsetWidth > 0 && group.scrollWidth <= group.clientWidth, 'templates wrap in narrow pane');
  group.style.removeProperty('width');
  group.hidden = wasHidden;
  const wasDark = document.body.classList.contains('bg-dark');
  document.body.classList.add('bg-dark');
  check(getComputedStyle(q('#composer')).getPropertyValue('--wb-surface').trim() ===
    getComputedStyle(document.body).getPropertyValue('--bg-elev').trim(), 'dark composer surface');
  document.body.classList.toggle('bg-dark', wasDark);
  const form = q('#composer');
  const originalClasses = form.className;
  const transition = form.style.transition;
  form.style.transition = 'none';
  for (const style of ['cbox-white', 'cbox-black']) {
    form.className = style;
    const css = getComputedStyle(form);
    const swatch = document.createElement('div');
    swatch.style.backgroundColor = css.getPropertyValue('--bg-elev-2');
    check(css.backgroundColor === swatch.style.backgroundColor, style);
  }
  form.className = originalClasses;
  form.style.transition = transition;
  template.querySelector('svg').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  check(q('#input').value.includes(template.dataset.prompt), 'template icon fills prompt');
  setInputValue('');
  renderSessions([{ id: 'a', title: 'Alpha', workspace: 'Demo' }]);
  q('.fold-btn').click();
  check(!q('.session-item'), 'collapse');
  q('.fold-btn').click();
  check(q('.session-item'), 'expand');
  setInputValue('Draft @file');
  check(!q('#send-btn').disabled && q('#wb-steer-label').hidden, 'send');
  thinkingSpec = { mode: 'steps', steps: [{ value: 'low' }, { value: 'high' }] };
  buildSlider();
  check(q('#wb-effort') && q('.wb-effort-stops button'), 'stepped effort');
  thinkingSpec = { mode: 'range', min: 0, max: 10, step: 1 };
  buildSlider();
  check(q('.fs-thumb') && !q('#wb-effort'), 'range effort');
  thinkingSpec = { mode: 'none' };
  buildSlider();
  check(!q('.fs-thumb'), 'no effort');
  const ctx = buildCtxPicker(12345, [131072], 262144);
  check(ctx.value() === 12345, 'custom context');
  ctx.node.querySelector('button').click();
  check(ctx.value() === 131072 && ctx.node.querySelector('.on'), 'preset');
  const cap = buildCapSeg4();
  check(cap.get() === undefined, 'keep');
  for (const [id, value] of [['unset', null], ['yes', true], ['no', false]]) {
    cap.node.querySelector('[data-cap=' + id + ']').click();
    check(cap.get() === value, 'cap ' + id);
  }
  atData = { skills: [{ display_name: 'Example', name: 'slug' }], plugins: [] };
  atStart = 6;
  drawAtPop('');
  q('.at-skill-pop button:last-child').click();
  check(q('#input').value === 'Draft @slug ', 'skill slug');
  setInputValue('Draft @file');
  const row = addUser('Hello @file');
  check(row.querySelector('.at-mention'), 'mention');
  openInlineEditor(row, 'Hello @file', 1);
  check(q('.wb-inline-input').value === 'Hello @file', 'prefill');
  q('.wb-inline-input').value = 'edited';
  q('.wb-inline-btn').click();
  check(row.querySelector('.at-mention') && q('#input').value === 'Draft @file', 'cancel');
  appendText('**test**');
  closeText();
  check(q('.msg-assistant strong'), 'markdown');
  addTool('test', { id: 'test', name: 'read_file', stats: { added: 2 } });
  settleToolResult('test', { success: false, error: 'failed' });
  check(q('.tool-denied') && !q('.diffstat'), 'tool result');
  addApproval({ session_id: sessionID, approval_id: 'a', tool: 'test' });
  check(q('.approval-btn'), 'approval');
  expireApprovals();
  check(!q('.approval-btn'), 'expire');
  renderTodoBar([{ content: 'Test', status: 'completed' }]);
  check(q('.todo-row'), 'plan');
  showActionPanel({ pages: [{ options: [] }, { options: [{ label: 'OK', value: 1 }] }] });
  q('.ap-dot:last-child').click();
  check(q('.ap-opt').textContent === 'OK', 'page');
  hideActionPanel();
  modelChoices = [{ id: 'a', provider_id: 'p' }, { id: 'b', provider_id: 'q' }];
  renderModelPop();
  q('.pop-prov-row').click();
  q('.pop-prov-item:last-child').click();
  check(q('.pop-opt-row .pop-opt').dataset.model === 'b', 'filter');
  q('#nav-models').click();
  await Promise.resolve();
  check(q('#page-models.active'), 'navigation');
  modelsCtl.patchState({
    providersCache: [{ id: 'p', name: 'P' }],
    modelsCache: [{ id: 'm', provider_id: 'p' }],
    provSel: ALL,
    batchMode: true
  });
  renderProvSide();
  renderModelList();
  q('.row-check').click();
  check(modelsCtl.state.batchSel.m, 'batch');
  toggleBatchPanel('del');
  check(!q('#m-batch-panel button').disabled, 'selected item');
  q('.row-check').click();
  check(q('#m-batch-panel button').disabled, 'empty selection');
  toggleBatchPanel('ctx');
  q('#m-batch-panel .ctx-chip').click();
  check(q('#m-batch-panel input').value === '1048576', 'batch preset');
  setBatchMode(false);
  renderMemories([{ id: 1, content: '<img>' }]);
  check(q('#mem-add').classList.contains('btn') && q('#mem-add').classList.contains('primary'), 'memory add button unified');
  const memEditBtn = q('#mem-items button');
  check(memEditBtn && getComputedStyle(memEditBtn).width !== '22px', 'memory item buttons are not clipped to 22px square');
  q('#mem-items button:last-child').click();
  await Promise.resolve();
  check(q('#mem-items .confirming') && !q('#mem-items img'), 'memory confirmation');
  openSkillEditor({ name: 'demo', scope: 'global', body: 'sample' });
  check(q('#skill-editor textarea').value === 'sample' && q('#skill-editor select').value === 'global', 'skill');
  closeSkillEditor();
  render(h(CFGSettings.Builtin, { plugin: { id: 'demo', settings_schema: [
    { key: 'n', type: 'int', default: 2 }, { key: 'b', type: 'bool', default: false }
  ] }, choices: [], save: async () => false }), q('#builtin-items'));
  const num = q('.bp-field input[type=number]');
  num.value = '5';
  num.dispatchEvent(new Event('change'));
  await Promise.resolve();
  await Promise.resolve();
  check(num.value === '2' && !num.disabled, 'rollback');
  const emit = data => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  sessionID = 'm-reopen';
  emit({ type: 'ready', config: { model: 'deepseek-flash', display_name: 'DeepSeek-V4.1-Flash', model_in_library: true }, sessions: [], worked: { 'm-reopen': 1200 } });
  replayHistory({ session_id: 'm-reopen', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }] });
  check(q('.msg-actions .act-model')?.textContent === 'DeepSeek-V4.1-Flash', 'reopen ready config populates action bar model immediately');
  model = ''; modelName = '';
  replayHistory({ session_id: 'm-reopen', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi2' }] }, { role: 'assistant', content: [{ type: 'text', text: 'hello2' }] }] });
  check(q('.msg-actions .act-model')?.textContent === '--', 'missing model initially falls back cleanly');
  renderCtxUsage({ session_id: 'm-reopen', default_model_id: 'm-late', model_id: 'm-late', model: 'Late Model', used: 10, budget: 100, percent: 10 });
  check(q('.msg-actions .act-model')?.textContent === 'Late Model', 'context event heals action bar model label');
  replayHistory({ session_id: 'a', messages: [] });
  emit({ type: 'busy', session_id: 'a' });
  emit({ type: 'reasoning', session_id: 'a', text: 'reason' });
  check(q('.reason-body')?.textContent === 'reason', 'reason');
  emit({ type: 'text', session_id: 'a', text: 'first' });
  emit({ type: 'busy', session_id: 'b' });
  emit({ type: 'text', session_id: 'b', text: 'second' });
  check(q('.msg-assistant')?.textContent === 'first', 'background isolation');
  replayHistory({ session_id: 'b', messages: [] });
  check(q('.msg-assistant')?.textContent === 'second', 'restore stream');
  emit({ type: 'idle', session_id: 'a' });
  check(viewRunning() && !runningSessions.has('a'), 'background idle');
  emit({ type: 'done', session_id: 'b' });
  emit({ type: 'idle', session_id: 'b', worked_ms: 2300 });
  workbench.updateView({ id: 'b', root: workspaceRoot, activeRoot: workspaceRoot, sessions: [], empty: false, status: 'done', ready: true });
  check(!anyRunning() && q('.msg-actions .act-btn') && q('.msg-actions .act-worked')?.textContent === '工作了 2 秒', 'reply actions with work duration');
  check(q('#wb-state').hidden && q('#wb-work').hidden, 'header hides done label and finished timer');
  addSteer('next', false);
  markSteerMerged();
  check(q('.msg-steer .bubble').dataset.rawText === 'next', 'steer');
  addRetry('timeout', 1, 2);
  q('.retry-more').click();
  await Promise.resolve();
  check(q('.retry-reason.show'), 'retry');
  removeRetry();
  buildNewProjectDialog();
  const blank = id => ({ id, title: '新会话', message_count: 0, workspace: workspaceRoot });
  renderSessions([blank('one'), blank('two'), { ...blank('used'), message_count: 1 }]);
  check(document.querySelectorAll('.session-item').length === 2, 'collapse old blanks');
  q('.blank-history button').click();
  await Promise.resolve();
  check(document.querySelectorAll('.session-item').length === 3, 'old blanks accessible');
  const requests = [];
  ws.send = data => requests.push(JSON.parse(data));
  ws.readyState = WebSocket.OPEN;
  wsReady = true;
  doNewSession();
  check(requests.length === 1 && requests[0].type === 'load_session' && requests[0].session_id === 'one', 'reuse blank');
  emit({ type: 'history', session_id: 'one', messages: [] });
  setInputValue('draft');
  for (let i = 0; i < 10; i++) q('[title="在此项目新建会话"]').click();
  q('#wb-new-task').click();
  check(requests.every(r => r.type !== 'new_session') && q('#input').value === 'draft' && sessionID === 'one', 'repeat plus');
  const previous = sessionID;
  wsReady = true;
  let posts = 0;
  let payload;
  window.fetch = async (url, opts) => {
    if (opts?.method === 'POST') {
      posts++;
      payload = JSON.parse(opts.body);
      return { ok: false, status: 409, json: async () => ({ error: 'duplicate' }) };
    }
    return { ok: true, text: async () => '{}' };
  };
  npWs = '/existing';
  q('#np-name').value = 'another';
  await Promise.all([confirmNewProject(), confirmNewProject()]);
  check(posts === 1 && payload.project_name === 'another', 'double submit');
  check(q('#np-error').textContent === 'duplicate' && !q('#np-create').disabled, 'conflict');
  check(sessionID === previous && q('#input').value === 'draft', 'keep current conversation');
  const sent = [];
  ws.readyState = WebSocket.OPEN;
  ws.send = text => sent.push(JSON.parse(text));
  window.fetch = async () => ({ ok: true, json: async () => ({ session_id: 'created', items: [] }),
    text: async () => JSON.stringify({ session_id: 'created', items: [] }) });
  await confirmNewProject();
  check(sent.length === 1 && sent[0].type === 'load_session' && sent[0].session_id === 'created', 'reuse first session');
  wsReady = false;
  ws.readyState = 0;
  buildTermuxHint();
  check(q('#np-name') && q('#th-install'), 'dialog templates');
  window.fetch = async () => ({ json: async () => ({ path: '/demo', parent: '/',
    items: [{ name: 'file.txt', path: '/demo/file.txt' }] }) });
  let picked;
  openBuiltinPicker('/demo', 'file', path => { picked = path; });
  await new Promise(resolve => setTimeout(resolve, 10));
  q('.picker-item:not(.picker-up)').click();
  q('#picker-ok').click();
  check(picked === '/demo/file.txt', 'file picker');
  openModelDetail('m');
  check(q('#m-detail .ctx-chip'), 'model detail');
  openNewModel('p');
  check(q('#m-detail .d-form'), 'new model');
  openProviderDetail('p');
  check(q('#m-detail .d-form'), 'provider');
  openProviderDetail('');
  const preset = q('#m-prov-preset');
  check(preset?.options.length === 7, 'provider presets');
  q('#m-detail .key-seg button:last-child').click();
  const secret = q('#m-detail .key-eye-wrap input');
  secret.value = 'example';
  secret.dispatchEvent(new Event('input'));
  q('#m-detail .key-eye').click();
  check(secret.type === 'text' && secret.value === 'example', 'reveal');
  preset.value = 'DeepSeek';
  preset.dispatchEvent(new Event('change'));
  check(secret.value === '' && secret.type === 'password', 'clear on provider change');
  const gsBtn = q('#wb-global-search');
  const ntBtn = q('#wb-new-task');
  check(gsBtn && ntBtn && gsBtn.getBoundingClientRect().bottom <= ntBtn.getBoundingClientRect().top, 'search above new task');
  check(getComputedStyle(ntBtn).backgroundColor === 'rgb(227, 239, 255)', 'new task uses light-blue background');
  gsBtn.click();
  check(q('#search-overlay') && !q('#search-overlay').classList.contains('hidden') && document.activeElement === q('#gs-input'), 'open global search');
  const searchURLs = [];
  window.fetch = async url => {
    searchURLs.push(url);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        ok: true, query: 'needle', total: 3, truncated: false,
        counts: { session: 1, message: 1, skill: 1 },
        results: [
          { type: 'session', id: 's-hit', session_id: 's-hit', title: 'Session needle', subtitle: 'Demo', score: 90 },
          { type: 'message', id: 's-hit:1', session_id: 's-hit', seq: 1, role: 'assistant', title: 'Session needle', subtitle: 'Demo · 回复', snippet: 'hit needle here', score: 80 },
          { type: 'skill', id: 'sk:needle', skill_name: 'needle-skill', title: 'Skill needle', subtitle: 'Demo skill', enabled: true, score: 70 }
        ]
      })
    };
  };
  q('#gs-input').value = 'needle';
  searchState.query = 'needle';
  await executeGlobalSearch();
  check(searchURLs.some(u => u.includes('/api/search?') && u.includes('q=needle')), 'search API called');
  check(q('#search-overlay mark')?.textContent === 'needle' && document.querySelectorAll('.wb-search-row').length === 3, 'render search hits');
  const searchModal = q('.wb-search-modal');
  const activeTab = q('.wb-search-tab.active');
  const selRow = q('.wb-search-row.sel');
  const rowTitle = q('.wb-search-row-title');
  const searchFoot = q('#gs-foot');
  check(getComputedStyle(searchModal).borderRadius === '16px', 'search modal uses 16px radius');
  check(activeTab && getComputedStyle(activeTab).fontSize === '13px' && getComputedStyle(activeTab).borderTopWidth === '0px' &&
    getComputedStyle(activeTab).backgroundColor === 'rgb(241, 243, 245)', 'active search tab is borderless 13px with #F1F3F5 bg');
  check(selRow && getComputedStyle(selRow).borderRadius === '6px' && getComputedStyle(selRow).borderTopWidth === '0px' &&
    getComputedStyle(selRow).backgroundColor === 'rgb(241, 243, 245)', 'selected search row is borderless 6px with #F1F3F5 bg');
  check(rowTitle && getComputedStyle(rowTitle).fontSize === '14px', 'search result title uses 14px');
  check(searchFoot && getComputedStyle(searchFoot).fontSize === '12px' && q('#gs-foot kbd'), 'search footer uses 12px with keycaps');
  check(q('.wb-search-type-icon svg') && !q('.wb-search-badge'), 'search rows use linear SVG icons instead of colored badges');
  check(getComputedStyle(q('#gs-results')).minHeight === '0px', 'search results height is dynamic without fixed min-height');
  const archivedCheckbox = document.querySelectorAll('.wb-search-checkbox');
  check(archivedCheckbox.length >= 1, 'search filter toggles render as checkboxes');
  archivedCheckbox[archivedCheckbox.length - 1].click();
  await Promise.resolve();
  check(searchURLs.some(u => u.includes('archived=0')), 'unchecking archived filter re-queries without archived');
  archivedCheckbox[archivedCheckbox.length - 1].click();
  await Promise.resolve();
  const skillActionBtn = q('.wb-search-row-wrap button.wb-search-row-action');
  check(skillActionBtn && !skillActionBtn.closest('button[role="option"]'), 'skill manage button is flat sibling button');
  q('#gs-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  check(document.querySelectorAll('.wb-search-row')[1].classList.contains('sel'), 'arrow selects message hit');
  const jumpSent = [];
  sessionChanging = false;
  wsReady = true;
  ws.readyState = WebSocket.OPEN;
  ws.send = raw => jumpSent.push(JSON.parse(raw));
  q('#gs-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const searchClosed = el => el.classList.contains('hidden') || el.classList.contains('leaving');
  check(searchClosed(q('#search-overlay')) && jumpSent.some(m => m.type === 'load_session' && m.session_id === 's-hit'), 'enter jumps to session');
  emit({
    type: 'history', session_id: 's-hit',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hit needle here' }] }
    ]
  });
  check(q('[data-msg-seq="1"]')?.classList.contains('wb-search-flash'), 'scroll highlight matched message');
  q('#search-overlay').dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'uiFadeOut' }));
  check(q('#search-overlay').classList.contains('hidden'), 'search hidden after fade');
  wsReady = false;
  ws.readyState = 0;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  check(!q('#search-overlay').classList.contains('hidden'), 'Ctrl+K opens search');
  q('#search-overlay').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check(searchClosed(q('#search-overlay')), 'Escape closes search');
  check(!q('#mcp-entry') && !q('#mcp-list') && q('#page-mcp'), 'sidebar mcp removed and settings page kept');
  const pinCalls = [];
  window.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : {};
    pinCalls.push({ url, body });
    const respond = payload => ({
      ok: true, status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload
    });
    if (url === '/api/sessions/pinned') {
      return respond({ ok: true, id: body.id, pinned: !!body.pinned, pinned_at: body.pinned ? 500 : 0 });
    }
    if (url === '/api/workspaces/pinned') {
      return respond({ ok: true, workspace: body.workspace, pinned: !!body.pinned, pinned_at: body.pinned ? 600 : 0 });
    }
    if (String(url).startsWith('/api/sessions')) return respond({ items: [] });
    return respond({ ok: true, items: [] });
  };
  renderSessions([
    { id: 'u-norm', title: 'Normal Session', workspace: '/ws-a', workspace_name: 'Alpha', pinned_at: 0, workspace_pinned_at: 0 },
    { id: 'p-sess', title: 'Pinned Session', workspace: '/ws-b', workspace_name: 'Beta', pinned_at: 400, workspace_pinned_at: 200 }
  ]);
  check(!q('#pinned-section').hidden && q('#pinned-section .wb-pinned-item[data-id="p-sess"]'), 'pinned section renders pinned session');
  check(q('#session-list > .ws-group')?.classList.contains('pinned'), 'pinned project sorts first');
  q('.session-item[data-id="u-norm"] > .pin-btn').click();
  for (let i = 0; i < 20 && !q('#pinned-section .wb-pinned-item[data-id="u-norm"]'); i++) await Promise.resolve();
  check(pinCalls.some(c => c.url === '/api/sessions/pinned' && c.body.id === 'u-norm' && c.body.pinned === true), 'pin session button calls API');
  check(document.querySelectorAll('#pinned-section .wb-pinned-item').length === 2, 'pinned section updates immediately');
  await toggleWorkspacePin('/ws-a', true);
  check(pinCalls.some(c => c.url === '/api/workspaces/pinned' && c.body.workspace === '/ws-a' && c.body.pinned === true), 'pin workspace calls API');
  check(document.querySelectorAll('.ws-group.pinned').length === 2, 'pinned workspace updates immediately');
  check(!q('#composer-ctx-pill'), 'no inline context pill inside composer');
  renderCtxUsage({ used: 44, budget: 1000, percent: 0.1 });
  const ring = q('#composer-ctx-ring');
  const track = q('#composer-ctx-track');
  const path = q('#composer-ctx-path');
  check(!ring.hasAttribute('hidden') && getComputedStyle(ring).display !== 'none' && ring.style.getPropertyValue('--ctx-ring-pct') === '2.5', 'composer context border arc visible on small usage');
  renderCtxUsage({ used: 500, budget: 1000, percent: 50 });
  const vb0 = ring.getAttribute('viewBox');
  check(!ring.hasAttribute('hidden') && getComputedStyle(ring).display !== 'none' && ring.style.getPropertyValue('--ctx-ring-pct') === '50', 'composer context ring at 50%');
  check(track && track.getAttribute('d') === path.getAttribute('d'), 'composer context border track aligns with fill path');
  const compEl = q('#composer');
  void compEl.offsetWidth;
  compEl.getAnimations().forEach(a => a.finish());
  const btc = getComputedStyle(compEl).borderTopColor;
  check(btc === 'rgba(0, 0, 0, 0)' || btc === 'transparent', 'composer border yields cleanly to context ring: ' + btc);
  q('#rotate-hint-dismiss')?.click();
  check(q('#rotate-hint')?.classList.contains('dismissed'), 'rotate hint can be dismissed');
  q('#input').style.height = '136px';
  syncComposerCtxRingLayout();
  const vb1 = ring.getAttribute('viewBox');
  check(vb1 && vb1 !== vb0, 'composer context ring adapts to variable height');
  q('#input').style.height = '';
  renderCtxUsage({ used: 1200, budget: 1000, percent: 120, compressed: true });
  check(ring.classList.contains('full') && ring.classList.contains('danger') && ring.style.getPropertyValue('--ctx-ring-pct') === '100', 'composer context ring full loop at limit');
  renderCtxUsage(null);
  check(ring.hasAttribute('hidden') && getComputedStyle(ring).display === 'none', 'composer context ring hides cleanly on reset');
  model = 'm'; modelName = 'Demo'; modelInLib = true;
  thinkingSpec = { mode: 'steps', steps: [{ value: 'disable', label: 'Disable' }, { value: 'high', label: 'High' }] };
  thinkingVal = 'disable';
  renderModelBtn();
  check(q('#model-level').textContent === '关闭思考', 'disable thinking label localized');
  q('#open-archived-btn').click();
  await Promise.resolve();
  check(!q('#settings-overlay').classList.contains('hidden') && q('#page-archived').classList.contains('active'), 'archive shortcut opens archived page');
  q('#nav-back').click();
  q('#settings-overlay').dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'uiFadeOut' }));
  check(document.querySelectorAll('.settings-page.active').length === 1, 'single page');
  if (!document.title.startsWith('FAIL')) document.title = 'PASS ' + count;
}

const server = http.createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1);
  if (!/^[\w.-]+\.(js|css|html)$/.test(file) || !fs.existsSync(path.join(base, file))) {
    res.writeHead(404).end();
    return;
  }
  let src = fs.readFileSync(path.join(base, file), 'utf8');
  if (file === 'index.html') src = src.replace('<head>', '<head><script>(' + setup + ')()</script>');
  if (file === 'ui.js') src = src.slice(0, src.lastIndexOf('})();')) +
    '\n;(' + exercise + ')().catch(e => document.title = "FAIL " + e.stack.slice(0, 300));})();';
  const type = { js: 'application/javascript', css: 'text/css', html: 'text/html' }[file.split('.').pop()];
  res.setHeader('Content-Type', type + '; charset=utf-8');
  res.end(src);
}).listen(0, '127.0.0.1', () => {
  execFile(browser, ['--headless', '--disable-gpu', '--window-size=' + (process.env.CFG_VIEWPORT || '1366,900'),
    ...(process.env.CFG_REDUCED_MOTION === '1' ? ['--force-prefers-reduced-motion'] : []), '--disable-background-networking', '--no-first-run',
    '--user-data-dir=' + profile, '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/'],
  { windowsHide: true, timeout: 30000, maxBuffer: 4000000 }, (error, out) => {
    const result = out.match(/<title>([\s\S]*?)<\/title>/)?.[1];
    console.log(error?.message || result || 'Missing title');
    if (error || !result?.startsWith('PASS ')) process.exitCode = 1;
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
});
