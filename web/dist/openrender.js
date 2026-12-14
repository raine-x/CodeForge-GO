// OpenRender 0.1.0, IR v1. One engine per visible assistant segment.
// Only this adapter owns WASM pointers. A failed segment stays on CFG's renderer.
(function () {
  'use strict';

  function create(ex, root) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const nodes = new Map();
    let engine = ex.or_engine_new(0);
    if (!engine) throw new Error('OpenRender allocation failed');
    ex.or_engine_set_throttle_ms(engine, 0);
    ex.or_engine_set_previews(engine, false);
    ex.or_engine_set_drop_html(engine, false); // Emit literal text, never HTML.
    ex.or_engine_set_soft_break_as_space(engine, false);
    let received = 0;
    let suffix = '';

    function dispose() {
      const handle = engine;
      engine = 0;
      nodes.clear();
      if (handle) ex.or_engine_free(handle);
    }

    function feed(text) {
      const bytes = encoder.encode(text);
      received += bytes.length;
      if (received > 16 * 1024 * 1024) throw new Error('OpenRender document limit');
      const ptr = ex.or_alloc(bytes.length);
      if (!ptr) throw new Error('OpenRender input allocation failed');
      let out;
      try {
        new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
        out = ex.or_engine_feed(engine, ptr, bytes.length);
      } finally {
        ex.or_free_buffer(ptr, bytes.length);
      }
      if (!out) throw new Error('OpenRender rejected input');
      try {
        const memory = new Uint8Array(ex.memory.buffer);
        const end = memory.indexOf(0, out);
        if (end < 0) throw new Error('Incomplete OpenRender response');
        return JSON.parse(decoder.decode(memory.subarray(out, end)));
      } finally {
        ex.or_string_free(out);
      }
    }

    function apply(op) {
      if (op.op === 'put') {
        const block = op.block;
        const old = nodes.get(block.id);
        const node = renderBlock(block);
        if (old) {
          if (old.isEqualNode(node)) return;
          if (old.className === 'md-table' && node.className === 'md-table') {
            old.replaceChildren(...node.childNodes);
            return;
          }
          if (old.tagName === 'PRE' && node.tagName === 'PRE') {
            old.querySelector('code').textContent = node.textContent;
            return;
          }
          old.replaceWith(node);
        } else {
          root.appendChild(node);
        }
        nodes.set(block.id, node);
        return;
      }
      const node = nodes.get(op.id);
      if (!node) throw new Error('Unknown OpenRender block');
      switch (op.op) {
        case 'append': // Large fenced code blocks spill complete lines.
          node.querySelector('code').append(op.text);
          break;
        case 'close': break;
        case 'remove':
          node.remove();
          nodes.delete(op.id);
          break;
        default: throw new Error('Unknown OpenRender operation');
      }
    }

    function append(text) {
      if (!engine) return false;
      if (!text) return true;
      // Match CFG-specific syntax even when delimiters span two WS frames.
      const sample = suffix + text;
      suffix = sample.slice(-8);
      if (/\$|\\[\[(]|<svg\b|!\[|\x00/i.test(sample)) return false;
      const delta = feed(text);
      if (delta.v !== 1) throw new Error('Unsupported OpenRender version');
      for (const op of delta.ops) apply(op);
      return true;
    }
    return { append, dispose };
  }

  // Model output never becomes HTML. Only the host selects tags and URL schemes.
  function spans(parent, items = []) {
    for (const span of items) {
      if (span.type === 'softbreak' || span.type === 'hardbreak') {
        parent.appendChild(document.createElement('br'));
        continue;
      }
      if (span.type !== 'text' && span.type !== 'code') throw new Error('Unsupported span');
      let target = parent;
      if (span.url && /^https?:\/\//i.test(span.url)) {
        target = parent.appendChild(document.createElement('a'));
        target.href = span.url;
        target.target = '_blank';
        target.rel = 'noopener';
      }
      if (span.bold) target = target.appendChild(document.createElement('strong'));
      if (span.italic) target = target.appendChild(document.createElement('em'));
      if (span.type === 'code') target = target.appendChild(document.createElement('code'));
      target.append(span.text || '');
    }
    return parent;
  }

  function renderBlock(block) {
    switch (block.type) {
      case 'paragraph':
        return spans(document.createElement(block.quote ? 'blockquote' : 'p'), block.spans);
      case 'heading':
        return spans(document.createElement('h' + Math.min(6, Math.max(1, block.level))), block.spans);
      case 'rule': return document.createElement('hr');
      case 'list_item': {
        const list = document.createElement(block.marker?.ordered ? 'ol' : 'ul');
        if (block.marker?.ordered) list.start = block.marker.number;
        const item = list.appendChild(document.createElement('li'));
        if (block.checked != null) item.append(block.checked ? '[x] ' : '[ ] ');
        spans(item, block.spans);
        return list;
      }
      case 'code_block': {
        if (/^(chart|svg)$/i.test(block.lang)) throw new Error('CFG visual fence');
        const pre = document.createElement('pre');
        pre.appendChild(document.createElement('code')).textContent = block.text || '';
        return pre;
      }
      case 'table': {
        const wrap = document.createElement('div');
        wrap.className = 'md-table';
        const table = wrap.appendChild(document.createElement('table'));
        const data = block.table;
        function row(section, tag, cells) {
          const tr = section.appendChild(document.createElement('tr'));
          cells.forEach((cell, i) => {
            const td = tr.appendChild(document.createElement(tag));
            const alignment = data.align[i];
            if (['left', 'right', 'center'].includes(alignment)) td.style.textAlign = alignment;
            spans(td, cell);
          });
        }
        row(table.appendChild(document.createElement('thead')), 'th', data.header);
        const body = table.appendChild(document.createElement('tbody'));
        for (const cells of data.rows) row(body, 'td', cells);
        return wrap;
      }
      default: throw new Error('Unsupported OpenRender block');
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = create;
    return;
  }
  if (typeof WebAssembly === 'undefined') return;
  // Static asset, no API requests or external CDN. Never delay the first token.
  fetch('/openrender.wasm').then(response => {
    if (!response.ok) throw new Error('OpenRender unavailable');
    return response.arrayBuffer();
  }).then(bytes => WebAssembly.instantiate(bytes, {})).then(({ instance }) => {
    window.CFGOpenRender = root => create(instance.exports, root);
  }).catch(() => { /* The native JS renderer remains available. */ });
})();
