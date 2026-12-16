// Keep the layout editable as HTML. Compile only the bundled, inert template.
// Dynamic regions have separate roots so streaming never reconciles form controls.
(function (root) {
  'use strict';
  const { h, render, Fragment, Component } = root.preact;
  const layout = document.getElementById('app-layout');
  const views = new Map();
  const pages = new Map();
  const regions = new Set(['app', 'sidebar', 'main', 'composer-wrap', 'wb-inspector',
    'settings-overlay', 'wb-confirm', 'wb-welcome', 'messages']);

  class SettingsTab extends Component {
    componentDidMount() {
      const group = pages.get(this.props.page) || [];
      group.push(this);
      pages.set(this.props.page, group);
    }
    render({ tag, attrs, children, tab }, { active = this.props.page === 'general' }) {
      const base = attrs.class.split(' ').filter(c => c !== 'active').join(' ');
      return h(tag, { ...attrs, class: base + (active ? ' active' : ''),
        'aria-current': tab && active ? 'page' : null }, children);
    }
  }

  function Region({ tag, attrs, children }) {
    return h(tag, attrs, children);
  }

  function compile(node) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1) return null;
    const tag = node.localName;
    const attrs = {};
    for (const { name, value } of node.attributes) {
      attrs[name] = /^(disabled|hidden|required|checked|multiple|selected|autofocus|readonly)$/.test(name) ? true : value;
    }
    const children = Array.from(node.childNodes, compile);
    if (node.id === 'composer-actions') {
      views.set(node.id, children.filter(v => v && v.type));
      return h(tag, attrs);
    }
    const tab = node.matches('.nav-item[data-page], #nav-models');
    if (tab || node.matches('.settings-page')) {
      const page = tab ? node.dataset.page || 'models' : node.id.slice(5);
      return h(SettingsTab, { tag, attrs, page, tab }, children);
    }
    return regions.has(node.id) ? h(Region, { tag, attrs }, children) : h(tag, attrs, children);
  }

  function App() {
    return h(Fragment, null, Array.from(layout.content.childNodes, compile));
  }

  function ComposerActions({ desktop, running, stop, dim, hasText, tip }) {
    const [cancel, send] = views.get('composer-actions');
    const hidden = !desktop || !running;
    return h(Fragment, null,
      root.preact.cloneElement(cancel, { hidden }),
      root.preact.cloneElement(send, {
        class: stop && !desktop ? 'running' : dim || (desktop && stop) ? 'dim' : '',
        disabled: desktop && !hasText, title: tip, 'aria-label': tip
      }, send.props.children.map(child => child?.props?.id === 'wb-steer-label'
        ? root.preact.cloneElement(child, { hidden }) : child)));
  }

  function composer(state) {
    render(h(ComposerActions, state), document.getElementById('composer-actions'));
  }

  let active = 'general';
  function navigate(page) {
    if (!pages.has(page) || active === page) return;
    for (const view of pages.get(active)) view.setState({ active: false });
    for (const view of pages.get(page)) view.setState({ active: true });
    active = page;
  }

  const host = document.createElement('div');
  host.style.display = 'contents';
  layout.after(host);
  render(h(App), host);
  layout.remove();
  composer({ desktop: false, running: false, dim: true, tip: '发送' });
  function mountDialog(target, name) {
    const template = document.getElementById(name + '-layout');
    render(h(Fragment, null, Array.from(template.content.childNodes, compile)), target);
  }
  root.CFGApp = { navigate, composer, mountDialog };
})(window);
