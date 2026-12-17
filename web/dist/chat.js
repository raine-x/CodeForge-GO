// Each chat owns its stream. OpenRender maintains the Markdown subtree directly,
// while Preact updates the surrounding message content and interactive controls.
(function (root) {
  'use strict';
  root.createChatView = function createChatView(deps) {
    const { countLines, MENTION_SPLIT, mentionBody, ensureCol, scrollBottom, renderMD, onDelta } = deps;
    const { h, render, Component, Fragment } = root.preact;
    let currentTextEl = null;   // 当前流式输出的助手段落
    let liveMarkdown = null;
    let textBuffer = '';        // 当前段落的原始 markdown

    function MessageText({ text, shorten }) {
      const parts = String(text).split(MENTION_SPLIT);
      return parts.map((p, key) => {
        if (!p || p.charAt(0) !== '@' || p.length < 2) return p;
        const body = mentionBody(p);
        const path = shorten && /[\\/]/.test(body);
        const name = path ? body.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || body : body;
        return h('span', { key, class: 'at-mention', title: path ? body : null },
          shorten ? '@' + name : p);
      });
    }

    function renderUserText(container, text, opts) {
      const shorten = !opts || opts.shortenPath !== false;
      render(h(Fragment, null, h(MessageText, { text, shorten }), shorten ? null : '\u200b'), container);
    }

    function ToolContent({ tool, duration, error }) {
      const { stats, status, label } = tool;
      return h(Fragment, null,
        status === 'running' && h('span', { class: 'tool-spinner' }),
        h('span', { class: 'wb-tool-label' }, label),
        !error && !!stats?.added && h('span', { class: 'diffstat add' }, '+' + stats.added),
        !error && !!stats?.removed && h('span', { class: 'diffstat del' }, '−' + stats.removed),
        tool.exit != null && h('span', { class: 'wb-tool-tag ' + (tool.exit === 0 ? 'exit-ok' : 'exit-error') }, 'exit ' + tool.exit),
        duration != null && h('span', { class: 'wb-tool-tag' },
          duration >= 1000 ? (duration / 1000).toFixed(1) + ' s' : duration + ' ms'),
        error && h('span', { class: 'tool-denied wb-tool-tag', title: error },
          error.includes('审批超时') ? '审批超时' : error.includes('用户拒绝') ? '已拒绝' : '未成功'));
    }

    function paintTool(row, tool, duration, error) {
      row.dataset.state = tool.status;
      row.classList.toggle('running', tool.status === 'running');
      row.classList.toggle('denied', !!error);
      render(h(ToolContent, { tool, duration, error }), row);
    }

    function releaseMarkdown() {
      const active = liveMarkdown;
      liveMarkdown = null;
      try { active?.dispose(); } catch (_) { /* WASM trap: keep the JS fallback usable. */ }
    }
    function resetText() {
      releaseMarkdown();
      currentTextEl = null; textBuffer = '';
    }
    function closeText() {
      // 结束时按回放规则定稿一次，确保重新打开会话后格式一致。
      try {
        if (currentTextEl && (liveMarkdown || currentTextEl.querySelector('.md-drawing'))) {
          paintMarkdown(renderMD(textBuffer));
        }
      } finally {
        resetText();
      }
    }
    function appendText(delta, live = false) {
      if (!delta) return;
      textBuffer += delta;
      onDelta(delta);
      if (!currentTextEl) {
        currentTextEl = document.createElement('div');
        currentTextEl.className = 'msg-assistant md';
        ensureCol().appendChild(currentTextEl);
        if (live && window.CFGOpenRender) {
          try { liveMarkdown = window.CFGOpenRender(currentTextEl); } catch (_) { releaseMarkdown(); }
        }
      }
      if (liveMarkdown) {
        let applied = false;
        try { applied = liveMarkdown.append(delta); } catch (_) { /* fall through */ }
        if (applied) {
          scrollBottom();
          return;
        }
        releaseMarkdown();
      }
      paintMarkdown(renderMD(textBuffer, true));
      scrollBottom();
    }
    function paintMarkdown(html) {
      // 保留已经完成的图片节点和宽表滚动位置，仅替换发生变化的尾部。
      if (currentTextEl.querySelector('.md-figure, .md-table, .md-drawing')) {
        const next = document.createElement('template');
        next.innerHTML = html;
        let old = currentTextEl.firstChild;
        while (old && old.isEqualNode(next.content.firstChild)) {
          old = old.nextSibling;
          next.content.firstChild.remove();
        }
        while (old) {
          const after = old.nextSibling;
          old.remove();
          old = after;
        }
        currentTextEl.appendChild(next.content);
      } else {
        currentTextEl.innerHTML = html;
      }
    }


    function Reasoning({ text, expanded }) {
      return h(Fragment, null,
        h('summary', null, '思考过程', expanded && h('span', { class: 'wb-reason-preview' }, text.trim().slice(-140))),
        h('div', { class: 'reason-body' + (countLines(text) > 10 ? ' scroll' : '') }, text));
    }

    class Retry extends Component {
      render({ reason, times }, { expanded }) {
        return h(Fragment, null,
          h('span', { class: 'retry-label' }, '请求失败，正在重试…' + times),
          h('button', { class: 'retry-more', type: 'button', 'aria-expanded': String(!!expanded),
            onClick: () => this.setState({ expanded: !expanded }) }, expanded ? '收起' : '详情'),
          h('span', { class: 'retry-reason' + (expanded ? ' show' : '') }, '原因：' + (reason || '未知错误')));
      }
    }

    function Steer({ text, merged }) {
      return h('div', { class: 'bubble', 'data-raw-text': text },
        h('span', { class: 'steer-tag' }, merged ? '转向 · 已并入上下文，本步起生效' : '转向 · 下一步生效，不打断当前任务'),
        h('div', null, h(MessageText, { text, shorten: true })));
    }

    class ReplyActions extends Component {
      componentWillUnmount() { clearTimeout(this.timer); }
      async copy() {
        try {
          await navigator.clipboard.writeText(this.props.replyText);
          this.setState({ copied: true });
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.setState({ copied: false }), 1200);
        } catch (_) { this.props.onError(); }
      }
      render({ modelName, model, workedText, regenerate }, { copied }) {
        const icon = (path, extra) => h('svg', { viewBox: '0 0 24 24', width: 14, height: 14,
          fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round',
          'stroke-linejoin': 'round' }, h('path', { d: path }), extra);
        return h(Fragment, null,
          h('button', { type: 'button', class: 'act-btn' + (copied ? ' done' : ''), title: '复制',
            'aria-label': '复制', onClick: () => this.copy() },
            icon('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
              h('rect', { x: 9, y: 9, width: 12, height: 12, rx: 2 }))),
          h('button', { type: 'button', class: 'act-btn', title: '重新生成', 'aria-label': '重新生成',
            onClick: regenerate }, icon('M21 12a9 9 0 1 1-2.64-6.36M21 3V9H15')),
          h('span', { class: 'act-model', title: model || '' }, modelName || model || '--'),
          !!workedText && h('span', { class: 'act-worked' }, workedText));
      }
    }

    return { renderUserText, paintTool, appendText, resetText, closeText, ReplyActions, Reasoning, Retry, Steer };
  };
})(globalThis);
