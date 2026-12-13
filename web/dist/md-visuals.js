// 静态图形只通过图片解码器展示。模型输出不进入页面的 SVG DOM。
const MDVisuals = (function () {
  'use strict';

  function xml(text) {
    return String(text).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
    })[c]);
  }

  // 支持简写和常用的单数据集格式。过密、缺列或非有限值退回源码。
  function chart(source) {
    const spec = JSON.parse(source);
    const data = spec.data || spec;
    const series = data.datasets || spec.series;
    if (series && (!Array.isArray(series) || series.length !== 1)) return '';
    const values = series ? series[0].data : Array.isArray(data) ? data : data.values;
    const labels = data.labels || spec.labels;
    const type = spec.type;
    if (!['line', 'bar', 'pie'].includes(type) || !Array.isArray(values) ||
        !Array.isArray(labels) || !values.length || values.length > 12 ||
        labels.length !== values.length || !values.every(Number.isFinite) ||
        !labels.every(x => typeof x === 'string' || typeof x === 'number')) return '';
    const colors = ['#3565c7','#108575','#df8740','#9161bf','#d2546e','#568da9',
      '#5561a7','#7b9836','#b56587','#217e9e','#c39e35','#775749'];
    const title = typeof spec.title === 'string' ? spec.title : '';
    const n = values.length;
    const w = type === 'pie' ? 560 : Math.max(420, n * 76 + 70);
    const top = title ? 54 : 22;
    const h = top + (type === 'pie' ? Math.max(230, n * 23 + 12) : 244);
    function text(x, y, value, anchor, size) {
      return '<text x="'+x+'" y="'+y+'" fill="#334155" font-size="'+(size || 13)+
        '" text-anchor="'+(anchor || 'middle')+'">'+xml(value)+'</text>';
    }
    function short(label, limit) {
      const chars = Array.from(String(label));
      return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : label;
    }
    let body = title ? text(w/2, 27, short(title, Math.floor(w/17)), 'middle', 16) : '';
    if (type === 'pie') {
      const sum = values.reduce((a,b) => a + b, 0);
      if (values.some(v => v < 0) || !Number.isFinite(sum) || !sum) return '';
      const cy = (top + h) / 2;
      let offset = 0;
      values.forEach((v,i) => {
        const fraction = v / sum;
        if (fraction) body += '<circle cx="125" cy="'+cy+'" r="50" fill="none" stroke="'+colors[i]+
          '" stroke-width="100" pathLength="1" stroke-dasharray="'+fraction+' 1" stroke-dashoffset="'+
          (-offset)+'" transform="rotate(-90 125 '+cy+')"/>';
        offset += fraction;
        const y = cy + (i - (n-1)/2)*23;
        body += '<circle cx="267" cy="'+y+'" r="5" fill="'+colors[i]+'"/>' +
          text(280, y+4, short(labels[i], 12), 'start') + text(535, y+4, (fraction*100).toFixed(1)+'%', 'end');
      });
    } else {
      const low = Math.min(0, ...values), high = Math.max(0, ...values);
      const range = high - low || 1;
      if (!Number.isFinite(range)) return '';
      const step = (w-36)/n;
      const x = i => 18 + (i+.5)*step;
      const y = v => top + 24 + (high-v)/range*160;
      body += '<path stroke="#cbd5e1" d="M16 '+y(0)+' H'+(w-16)+'"/>';
      if (type === 'line') body += '<polyline fill="none" stroke="#3565c7" stroke-width="3" points="'+
        values.map((v,i) => x(i)+','+y(v)).join(' ')+'"/>';
      values.forEach((v,i) => {
        const width = Math.min(48, step*.55);
        body += type === 'bar' ?
          '<rect fill="#3565c7" rx="3" x="'+(x(i)-width/2)+'" width="'+width+'" y="'+
          Math.min(y(0),y(v))+'" height="'+Math.abs(y(v)-y(0))+'"/>' :
          '<circle cx="'+x(i)+'" cy="'+y(v)+'" r="4" fill="#3565c7"/>';
        body += text(x(i), y(v)+(v<0?17:-10), String(v).length>9?v.toExponential(2):v) +
          text(x(i), h-15, short(labels[i], Math.floor(step/14)));
      });
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+w+' '+h+
      '" width="'+w+'" height="'+h+'" font-family="system-ui,sans-serif"><title>'+
      xml(title || type)+'</title>'+body+'</svg>';
  }

  // 流式追加文字时，避免对同一幅图逐字重复解析 XML。
  let last;
  function picture(source, isChart) {
    if (last && last.source === source && last.isChart === isChart) return last.html;
    const html = render(source, isChart);
    if (html) last = { source, isChart, html };
    return html;
  }

  function render(source, isChart) {
    if (source.length > 512 * 1024) return '';
    try {
      let svg = isChart ? chart(source) : source.trim().replace(/^<\?xml[^?]*\?>\s*/i, '');
      if (!/^<svg(?=[\s/>])/.test(svg) || !/(?:<\/svg>|\/>)\s*$/.test(svg) ||
          /<!DOCTYPE|<\?|<(?:[\w.-]+:)?(?:script|foreignObject|iframe|object|embed|animate\w*|set|discard)\b|\son[\w:-]+\s*=|@import|url\((?!\s*['"]?#)|\b(?:href|src)\s*=\s*["'](?!#)/i.test(svg)) return '';
      if (!/^<svg\b[^>]*\sxmlns\s*=/.test(svg)) {
        svg = svg.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
      }
      let alt = 'SVG 图形', dimensions = '';
      if (typeof DOMParser !== 'undefined') {
        const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
        const root = doc.documentElement;
        if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg' ||
            doc.querySelector('parsererror') || doc.getElementsByTagName('*').length > 10000) return '';
        alt = root.querySelector('title')?.textContent || root.getAttribute('aria-label') || alt;
        const box = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
        const units = name => /^(\d+(?:\.\d+)?)(?:px)?$/.exec(root.getAttribute(name) || '');
        const width = Number(units('width')?.[1]), height = Number(units('height')?.[1]);
        if (!root.hasAttribute('viewBox') && width && height) {
          root.setAttribute('viewBox', '0 0 '+width+' '+height);
          svg = new XMLSerializer().serializeToString(root);
        }
        const w = width || (height && box[3] ? height*box[2]/box[3] : box[2]);
        const h = height || (width && box[2] ? width*box[3]/box[2] : box[3]);
        if (w > 0 && h > 0 && w <= 32768 && h <= 32768) {
          dimensions = ' width="'+Math.ceil(w)+'" height="'+Math.ceil(h)+'"';
        }
      }
      return '<figure class="md-figure"><img class="md-svg" alt="'+xml(alt)+'"'+dimensions+
        ' src="data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)+'"></figure>';
    } catch (_) {
      return '';
    }
  }

  return { picture };
})();
if (typeof module !== 'undefined') module.exports = MDVisuals;
