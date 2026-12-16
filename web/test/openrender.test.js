'use strict';
// Exercise the embedded core itself, including the live UI's fallback/reset paths.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const create = require('../dist/openrender.js');
const asset = name => fs.readFileSync(path.join(__dirname, '../dist', name));
const ex = new WebAssembly.Instance(new WebAssembly.Module(asset('openrender.wasm'))).exports;

class Element {
  constructor(tag) { this.tag = tag; this.tagName = tag.toUpperCase(); this.children = []; this.style = {}; }
  appendChild(node) { node.parent = this; this.children.push(node); return node; }
  append(text) { this.children.push(text); }
  replaceChildren(...nodes) { this.children = []; nodes.forEach(n => this.appendChild(n)); }
  get childNodes() { return this.children; }
  get textContent() { return this.children.map(n => n.textContent ?? n).join(''); }
  set textContent(text) { this.children = [text]; }
  isEqualNode(other) { return this.tag === other.tag && this.textContent === other.textContent; }
  replaceWith(other) { other.parent = this.parent; this.parent.children[this.parent.children.indexOf(this)] = other; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  querySelector(tag) { return this.children.find(c => c.tag === tag); }
}
global.document = {createElement: tag => new Element(tag)};

const root = new Element('div');
const stream = create(ex, root);
assert.ok(stream.append('# 标题\n\n**你好**'));
const heading = root.children[0];
assert.ok(stream.append('，世界\n\n'));
assert.equal(root.children[0], heading);
assert.equal(root.children[1].querySelector('strong').textContent, '你好');
assert.equal(root.children[1].textContent, '你好，世界');
assert.ok(stream.append('| A | B |\n| --- | --- |\n| x | y |\n'));
const table = root.children.at(-1);
assert.equal(table.className, 'md-table');
table.scrollLeft = 33;
assert.ok(stream.append('| z | w |\n\n'));
assert.equal(root.children.at(-1), table);
assert.equal(table.scrollLeft, 33);
assert.match(table.textContent, /xyzw/);
assert.ok(stream.append('```js\nif (a < b) {}\n' + 'abc\n'.repeat(3000)));
assert.ok(stream.append('last line\n```\n\n'));
assert.match(root.querySelector('pre').textContent, /last line/);
stream.dispose();
stream.dispose();
assert.equal(stream.append('ignored'), false);

const ui = asset('chat.js').toString();
const code = ui.slice(ui.indexOf('  function releaseMarkdown()'), ui.indexOf('  function paintMarkdown('));
function view(factory) {
  const col = new Element('div');
  const paint = [];
  const api = new Function('window', 'ensureCol', 'paintMarkdown', 'renderMD', 'scrollBottom',
    "let currentTextEl=null, liveMarkdown=null, textBuffer='', lastReply=''; const onDelta = delta => { lastReply += delta; };\n" +
    code + '\nreturn {appendText, closeText, resetText};')(
      {CFGOpenRender: factory}, () => col, html => paint.push(html), text => text, () => {});
  return { ...api, col, paint };
}
const live = view(el => create(ex, el));
live.appendText('first', true);
live.appendText(' second', true);
assert.deepEqual(live.paint, []);
live.closeText();
assert.deepEqual(live.paint, ['first second']);
live.appendText('abandoned', true);
live.resetText();
live.appendText('next', true);
live.appendText(' $x$', true);
live.appendText(' end', true);
assert.deepEqual(live.paint.slice(1), ['next $x$', 'next $x$ end']);
live.closeText();
live.appendText('history');
assert.equal(live.paint.at(-1), 'history');
for (const factory of [undefined, () => { throw Error('load'); },
  () => ({ append() { throw Error('trap'); }, dispose() {} })]) {
  const v = view(factory);
  v.appendText('prefix', true);
  v.appendText(' tail', true);
  assert.equal(v.paint.at(-1), 'prefix tail');
}
for (const [first, second] of [['<s', 'vg>'], ['```ch', 'art\n{}'], ['\\', '[x\\]']]) {
  const v = view(el => create(ex, el));
  v.appendText(first, true);
  v.appendText(second, true);
  assert.equal(v.paint.at(-1), first + second);
}
console.log('OpenRender WASM streaming, DOM reuse, reset, replay and fallback passed');
