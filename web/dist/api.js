// 统一 HTTP 请求与鉴权下载封装（供前端全部模块复用）。
(function (root) {
  'use strict';

  function api(url, opts) {
    opts = opts || {};
    if (opts.body && typeof opts.body !== 'string' && !(typeof FormData !== 'undefined' && opts.body instanceof FormData)) {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    function unpack(r) {
      var ok = r ? r.ok !== false : false;
      var status = r && typeof r.status === 'number' ? r.status : (ok ? 200 : 500);
      if (r && typeof r.text === 'function') {
        return r.text().then(function (t) {
          var data = {};
          try { data = t ? JSON.parse(t) : {}; } catch (_) { data = { error: t ? t.slice(0, 300) : '响应格式无效' }; ok = false; }
          return { ok: ok, status: status, data: data };
        });
      }
      if (r && typeof r.json === 'function') {
        return r.json().then(function (data) {
          return { ok: ok, status: status, data: data || {} };
        }).catch(function () {
          return { ok: false, status: status, data: { error: '响应解析失败' } };
        });
      }
      return Promise.resolve({ ok: ok, status: status, data: {} });
    }
    return fetch(url, opts).then(function (r) {
      // 服务重启会换令牌：第一次请求可能带着旧 Cookie 拿到 401，
      // 而服务端已在 401 响应里把新 Cookie 带回来了 —— 重试一次即可自愈，
      // 不必让用户手动刷新页面。
      if (r && r.status === 401) return fetch(url, opts).then(unpack);
      return unpack(r);
    }).catch(function (e) {
      return { ok: false, status: 0, data: { error: '服务不可达：' + (e && e.message ? e.message : e) } };
    });
  }

  function parseDispositionName(header, fallback) {
    if (!header) return fallback;
    var star = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (star && star[1]) {
      try { return decodeURIComponent(star[1].replace(/["']/g, '').trim()) || fallback; } catch (_) {}
    }
    var plain = /filename="?([^";]+)"?/i.exec(header);
    return (plain && plain[1]) ? plain[1].trim() : fallback;
  }

  async function download(url, fallbackName) {
    try {
      var res = await fetch(url);
      if (res && res.status === 401) res = await fetch(url);
      if (!res || !res.ok) {
        var msg = '导出失败';
        try {
          var d = await res.json();
          if (d && d.error) msg = d.error;
        } catch (_) {}
        return { ok: false, error: msg };
      }
      var blob = await res.blob();
      var name = parseDispositionName(res.headers && res.headers.get && res.headers.get('Content-Disposition'), fallbackName);
      var href = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = href;
      a.download = name || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(href); }, 1000);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: '导出失败：' + (e && e.message ? e.message : e) };
    }
  }

  root.CFGApi = api;
  root.CFGDownload = download;
  if (typeof module === 'object' && module.exports) module.exports = { api: api, download: download };
})(globalThis);
