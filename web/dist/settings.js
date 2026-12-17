(function (root) {
  'use strict';
  const { h, Component, Fragment } = root.preact;
  const div = (cls, ...children) => h('div', { class: cls }, ...children);
  const span = (cls, text) => h('span', { class: cls }, text);
  const button = (cls, text, onClick, disabled = false) =>
    h('button', { type: 'button', class: cls, onClick, disabled, title: text }, text);

  class ConfirmDelete extends Component {
    async submit() {
      if (this.busy) return;
      this.busy = true;
      this.setState({ busy: true });
      try { await this.props.remove(); }
      finally {
        this.busy = false;
        this.setState({ busy: false, armed: false });
      }
    }
    render({ cls = '' }, { armed, busy }) {
      if (!armed) return button(cls, '删除', () => this.setState({ armed: true }));
      return h(Fragment, null,
        button((cls + ' confirming').trim(), '确认删除', () => this.submit(), busy),
        button(cls, '取消', () => this.setState({ armed: false }), busy));
    }
  }

  function Memory({ item, edit, remove }) {
    return div('mem-item', span('mem-text', item.content),
      span('mem-time', new Date(item.updated_at || item.created_at).toLocaleDateString()),
      button('label-btn', '编辑', edit), h(ConfirmDelete, { cls: 'label-btn', remove }));
  }

  function Mcp({ plugin: p, toggle, remove }) {
    const label = p.display_name || p.name;
    const detail = p.command ? p.command + ' ' + (p.args || []).join(' ') : p.endpoint || p.path || '';
    return div('model-item',
      div('mi-main', div('mi-name', label + '　' + p.type,
        label !== p.name && span('mi-alias', p.name)),
      div('mi-id', detail, p.description && ' — ' + p.description,
        p.configured && !p.enabled && ' · 进程未运行。请检查启动命令、参数与依赖')),
      span('mi-badge' + (p.enabled ? ' ok' : p.configured ? ' err' : ''),
        p.enabled ? '运行中' : p.configured ? '加载失败' : '已停用'),
      div('mi-actions', button('apply', p.configured ? '停用' : '启用', toggle),
        h(ConfirmDelete, { remove })));
  }

  class Switch extends Component {
    async change(input) {
      const enabled = input.checked;
      input.disabled = true;
      try {
        if (!await this.props.save(enabled)) input.checked = !enabled;
      } finally { input.disabled = false; }
    }
    render({ enabled, label }) {
      return h('label', { class: 'bp-switch' },
        h('input', { type: 'checkbox', checked: !!enabled, 'aria-label': label,
          onChange: e => this.change(e.currentTarget) }), span('track'));
    }
  }

  class Skill extends Component {
    componentDidUpdate(prevProps) {
      if (prevProps.skill?.enabled !== this.props.skill?.enabled || prevProps.skill?.name !== this.props.skill?.name) {
        this.setState({ enabled: this.props.skill?.enabled });
      }
    }
    render({ skill: sk, scopeLabel, toggle, edit, remove, exportSkill }, { enabled = sk.enabled }) {
      const scope = sk.scope || 'workspace';
      const writable = scope === 'workspace' || scope === 'global';
      const meta = [];
      if (sk.args?.length) meta.push('参数：' + sk.args.map(a => a.name + (a.required ? '*' : '')).join(', '));
      if (sk.resources?.length) meta.push('附属文档：' + sk.resources.length + ' 份');
      if (sk.model_hint) meta.push('建议模型：' + sk.model_hint);
      return div('skill-item', div('sk-head',
        h('span', { class: 'sk-dot' + (enabled ? ' on' : ''), title: enabled ? '已启用' : '已停用' }),
        div('sk-name', sk.display_name && sk.display_name !== sk.name ? sk.display_name + '（' + sk.name + '）' : sk.name),
        span('sk-scope ' + scope, scopeLabel),
        div('sk-actions',
          writable && h(Switch, { enabled, label: sk.name, save: async next => {
            if (!await toggle(next)) return false;
            this.setState({ enabled: next });
            return true;
          } }),
          writable && button('sk-btn', '编辑', edit),
          exportSkill
            ? button('sk-btn', '导出', exportSkill)
            : h('a', { class: 'sk-btn', href: '/api/skills/export?name=' + encodeURIComponent(sk.name),
              download: sk.name + '.zip' }, '导出'),
          writable && h(ConfirmDelete, { cls: 'sk-btn danger', remove }))),
        sk.description && div('sk-desc', sk.description),
        !!sk.triggers?.length && div('sk-triggers', '触发词：' + sk.triggers.join('、')),
        !!meta.length && div('sk-meta', meta.join(' · ')), sk.path && div('sk-path', sk.path));
    }
  }

  class PluginField extends Component {
    componentDidUpdate(prevProps) {
      if (prevProps.current !== this.props.current || prevProps.field?.key !== this.props.field?.key) {
        this.setState({ value: this.props.current ?? this.props.field?.default });
      }
    }
    async change(input, previous) {
      const { field: f, save } = this.props;
      let next = input.value.trim();
      if (f.type === 'bool') next = input.checked;
      if (f.type === 'int') {
        next = parseInt(next, 10);
        if (!Number.isFinite(next)) { input.value = previous ?? 0; return; }
        next = Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, next));
      }
      if (f.type === 'string_list') next = next.split(',').map(v => v.trim()).filter(Boolean);
      input.disabled = true;
      try {
        const value = await save({ [f.key]: next }) ? next : previous;
        this.setState({ value });
      } finally { input.disabled = false; }
    }
    render({ field: f, current, choices }, { value = current ?? f.default }) {
      const props = { 'aria-label': f.label || f.key, onChange: e => this.change(e.currentTarget, value) };
      let input;
      if (f.type === 'bool') input = h('input', { ...props, type: 'checkbox', checked: !!value });
      else if (f.type === 'int') input = h('input', { ...props, type: 'number', value: value ?? 0,
        min: f.min, max: f.max, step: 1 });
      else if (f.type === 'enum' || f.type === 'model_picker') {
        const options = f.type === 'model_picker' ? [['', '跟随默认模型'], ...choices.map(m => [m.id, m.name || m.id])]
          : (f.options || []).map(v => [v, v]);
        input = h('select', { ...props, value: value ?? '' },
          options.map(([id, name]) => h('option', { key: id, value: id }, name)));
      } else input = h('input', { ...props, type: 'text', value: Array.isArray(value) ? value.join(', ') : value ?? '' });
      return div('bp-field', span('bp-field-label', f.label || f.key), input,
        f.unit && span('bp-setting-unit', f.unit), f.description && span('bp-field-desc', f.description));
    }
  }

  function Builtin({ plugin: p, choices, save }) {
    const labels = { always: '常驻', trigger_once: '按次触发', session_engaged: '多轮会话态' };
    const tags = [labels[p.activation] || p.activation, ...(p.triggers || [])].filter(Boolean);
    return div('bp-item', div('bp-main', div('bp-name', p.name),
      p.purpose && div('bp-purpose', p.purpose), p.when_to_use && div('bp-when', '调用时机：' + p.when_to_use),
      !!tags.length && div('bp-tags', tags.map(tag => span('bp-tag', tag)))),
      h(Switch, { enabled: p.enabled, label: p.name, save: enabled => save({ enabled }) }),
      Array.isArray(p.settings_schema) && !!p.settings_schema.length && div('bp-schema-list',
        p.settings_schema.map(field => h(PluginField, { key: field.key, field, choices,
          current: p.settings?.[field.key], save: patch => save({ settings: patch }) }))));
  }
  root.CFGSettings = { Memory, Mcp, Skill, Builtin };
})(window);
