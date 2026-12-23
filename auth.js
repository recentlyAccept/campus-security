/* 校园智能安防 · 门户登录态与公网 API 适配（v4：GitHub API 兜底获取最新隧道，避开 Pages CDN 缓存） */
(function () {
  var script = document.currentScript;
  var ROOT = script ? new URL('.', script.src).href : new URL('./', location.href).href;
  var LOCAL_CFG = window.SEC_CONFIG || {};
  var API_BASE = (LOCAL_CFG.API_BASE || (location.origin + '/sec-api')).replace(/\/+$/, '');
  var TOKEN_KEY = 'sec_portal_token';
  var USER_KEY = 'sec_portal_user';
  var REMOTE_CFG_KEY = 'sec_remote_cfg_v4';
  var nativeFetch = window.fetch.bind(window);

  function parseConfigText(text) {
    var m = String(text || '').match(/API_BASE\s*:\s*["']([^"']+)["']/);
    return m && m[1] ? m[1].replace(/\/+$/, '') : '';
  }

  function setApiBase(base) {
    if (!base) return;
    API_BASE = base.replace(/\/+$/, '');
    LOCAL_CFG = Object.assign({}, LOCAL_CFG || {}, { API_BASE: API_BASE });
    window.SEC_CONFIG = Object.assign({}, window.SEC_CONFIG || {}, { API_BASE: API_BASE });
  }

  /* 同步拉取 config.js（带时间戳，绕过浏览器缓存） */
  function refreshConfig() {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', ROOT + 'config.js?t=' + Date.now(), false);
      xhr.send(null);
      if (xhr.status === 200 || xhr.status === 0) {
        var base = parseConfigText(xhr.responseText || '');
        if (base) {
          setApiBase(base);
          return base;
        }
      }
    } catch (e) {}
    return '';
  }
  refreshConfig();

  /* GitHub Pages 的 config.js 会被 CDN 缓存约 10 分钟；隧道地址变化时，
     依次从 raw.githubusercontent / ghproxy / jsDelivr / GitHub Contents API 读取仓库最新 config.js，
     完全绕开 Pages CDN。GitHub API 未登录有每小时 60 次的 IP 限额，所以只作为最后的兜底。 */
  function githubRepo() {
    var m = (location.hostname || '').match(/^([^.]+)\.github\.io$/i);
    if (!m) return '';
    var seg = (location.pathname || '').split('/').filter(Boolean)[0];
    if (!seg) return '';
    return m[1] + '/' + seg;
  }

  function fetchWithTimeout(url, opts, ms) {
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, ms || 6000);
    var o = Object.assign({ cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }, opts || {});
    return nativeFetch(url, o).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) throw new Error('http ' + res.status);
      return res;
    }, function (err) { clearTimeout(timer); throw err; });
  }

  function configSources(repo, now) {
    var ts = '?t=' + now;
    var list = [
      'https://gh-proxy.com/https://raw.githubusercontent.com/' + repo + '/main/config.js' + ts,
      'https://raw.githubusercontent.com/' + repo + '/main/config.js' + ts,
      'https://ghproxy.net/https://raw.githubusercontent.com/' + repo + '/main/config.js' + ts,
      'https://cdn.jsdelivr.net/gh/' + repo + '@main/config.js' + ts
    ];
    return list;
  }

  function decodeBase64Utf8(b64) {
    var bin = atob(String(b64 || '').replace(/\s+/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return window.TextDecoder ? new TextDecoder('utf-8').decode(bytes) : bin;
  }

  var remotePending = null;
  function fetchRemoteConfig(force) {
    var now = Date.now();
    if (!force) {
      try {
        var c = JSON.parse(sessionStorage.getItem(REMOTE_CFG_KEY) || 'null');
        if (c && c.base && c.t && now - c.t < 30000) return Promise.resolve(c.base);
      } catch (e) {}
    }
    if (remotePending && !force) return remotePending;
    var repo = githubRepo();
    if (!repo) return Promise.resolve('');
    /* 多通道并行获取最新 config.js；拿到候选地址后再探测 /api/health，
       只采用真正能连通的后端，避免 jsDelivr 等 CDN 的旧缓存把页面带到过期隧道。 */
    var urls = configSources(repo, now);
    urls.push('https://api.github.com/repos/' + repo + '/contents/config.js?ref=main&t=' + now);
    var p = new Promise(function (resolve) {
      var done = false, sourcesPending = urls.length, checksPending = 0, best = '';
      function allDone() {
        if (done) return;
        if (sourcesPending <= 0 && checksPending <= 0) {
          done = true;
          if (best) {
            setApiBase(best);
            try { sessionStorage.setItem(REMOTE_CFG_KEY, JSON.stringify({ base: best, t: Date.now() })); } catch (e) {}
          }
          resolve(best);
        }
      }
      function accept(base) {
        if (done) return;
        done = true;
        setApiBase(base);
        try { sessionStorage.setItem(REMOTE_CFG_KEY, JSON.stringify({ base: base, t: Date.now() })); } catch (e) {}
        resolve(base);
      }
      function probe(base) {
        if (done) return;
        checksPending += 1;
        fetchWithTimeout(base + '/api/health', null, 4000)
          .then(function (r) { return r.json(); })
          .then(function (d) { if (d && d.status === 'UP') accept(base); })
          .catch(function () {})
          .then(function () { checksPending -= 1; allDone(); });
      }
      urls.forEach(function (u) {
        var isApi = u.indexOf('api.github.com') > 0;
        fetchWithTimeout(u, isApi ? { headers: { 'Accept': 'application/vnd.github+json' } } : null, 4000)
          .then(function (res) { return isApi ? res.json() : res.text(); })
          .then(function (data) {
            var txt = isApi ? (data && data.content ? decodeBase64Utf8(data.content) : '') : data;
            var base = parseConfigText(txt);
            if (!base) throw new Error('no api base');
            if (!best) best = base;
            sourcesPending -= 1;
            probe(base);
          })
          .catch(function () {
            sourcesPending -= 1;
            allDone();
          });
      });
    });
    remotePending = p;
    p.then(function () { if (remotePending === p) remotePending = null; });
    return p;
  }

  /* 启动时后台同步一次最新配置（不阻塞页面渲染） */
  fetchRemoteConfig(false);

  function getToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function getUser() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { return null; }
  }
  function setSession(token, user) {
    try { localStorage.setItem(TOKEN_KEY, token); localStorage.setItem(USER_KEY, JSON.stringify(user)); } catch (e) {}
  }
  function clearSession() {
    try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch (e) {}
  }
  function roleHome(user) {
    return ROOT + (user && user.role === 'admin' ? 'choose.html' : 'screen/index.html');
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 统一改写 /sec-api 请求：走公网隧道并自动附带登录令牌；隧道换地址时自动刷新配置/远程配置并重试 */
  function doApiFetch(base, suffix, opts, raw, stage) {
    stage = stage || 0;
    return nativeFetch(base + suffix, opts).then(function (res) {
      if (res.status === 401 && raw.indexOf('/auth/') < 0) {
        clearSession();
        if (!document.body || !document.body.dataset.noGuard) {
          location.replace(ROOT + 'index.html?expired=1');
        }
      }
      return res;
    }).catch(function () {
      if (stage >= 2) throw new Error('无法连接后端服务，请确认本机规则引擎与公网隧道已启动');
      var fresh = refreshConfig();
      if (fresh && fresh !== base) {
        return doApiFetch(fresh, suffix, opts, raw, stage + 1);
      }
      return fetchRemoteConfig(true).then(function (remote) {
        if (remote && remote !== base) {
          return doApiFetch(remote, suffix, opts, raw, 2);
        }
        throw new Error('无法连接后端服务，请确认本机规则引擎与公网隧道已启动');
      });
    });
  }

  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : ((input && input.url) || '');
    if (raw.indexOf('/sec-api') === 0) {
      var suffix = raw.slice('/sec-api'.length);
      var opts = {};
      if (init) { for (var k in init) opts[k] = init[k]; }
      var headers = new Headers(opts.headers || {});
      var tok = getToken();
      if (tok) headers.set('Authorization', 'Bearer ' + tok);
      opts.headers = headers;
      opts.cache = 'no-store';
      return doApiFetch(API_BASE, suffix, opts, raw, 0);
    }
    return nativeFetch(input, init);
  };

  function checkHealth() {
    function ping(base, stage) {
      var ctrl = window.AbortController ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 4500);
      return nativeFetch(base + '/health', { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
        .then(function (res) {
          clearTimeout(timer);
          if (!res.ok) throw new Error('health ' + res.status);
          return res.json();
        }).catch(function (err) {
          clearTimeout(timer);
          if (stage >= 2) throw err;
          var fresh = refreshConfig();
          if (fresh && fresh !== base) return ping(fresh, stage + 1);
          return fetchRemoteConfig(true).then(function (remote) {
            if (remote && remote !== base) return ping(remote, 2);
            throw err;
          });
        });
    }
    return ping(API_BASE, 0);
  }

  var SEC_AUTH = {
    ROOT: ROOT,
    API_BASE: API_BASE,
    apiBase: function () { return API_BASE; },
    refreshConfig: refreshConfig,
    refreshRemoteConfig: fetchRemoteConfig,
    checkHealth: checkHealth,
    user: getUser,
    token: getToken,
    clearSession: clearSession,
    roleHome: roleHome,
    esc: esc,

    login: function (username, password) {
      function doLogin(base, stage) {
        stage = stage || 0;
        return nativeFetch(base + '/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: username, password: password })
        }).catch(function () {
          if (stage >= 2) throw new Error('无法连接实时数据服务');
          var fresh = refreshConfig();
          if (fresh && fresh !== base) return doLogin(fresh, stage + 1);
          return fetchRemoteConfig(true).then(function (remote) {
            if (remote && remote !== base) return doLogin(remote, 2);
            throw new Error('无法连接实时数据服务');
          });
        });
      }
      return doLogin(API_BASE, 0).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.ok && data.token) setSession(data.token, data.user);
          return { ok: res.ok, status: res.status, data: data };
        });
      });
    },

    logout: function () {
      var tok = getToken();
      var req = tok ? nativeFetch(API_BASE + '/auth/logout', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + tok }
      }).catch(function () {}) : Promise.resolve();
      return req.then(function () {
        clearSession();
        location.replace(ROOT + 'index.html');
      });
    },

    /* 页面守卫：未登录 -> 登录页；非管理员访问管理页 -> 大屏 */
    guard: function (requiredRole) {
      var u = getUser(), t = getToken();
      if (!u && (window.SEC_CONFIG || LOCAL_CFG || {}).LOCAL_MODE && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        u = { id: 0, username: 'local', displayName: '本机管理员', role: 'admin', roleName: '管理员', local: true };
        t = 'local';
        setSession(t, u);
      }
      if (!u || !t) {
        location.replace(ROOT + 'index.html?expired=1');
        return false;
      }
      if (requiredRole === 'admin' && u.role !== 'admin') {
        location.replace(ROOT + 'screen/index.html');
        return false;
      }
      document.documentElement.style.visibility = '';
      document.addEventListener('DOMContentLoaded', function () {
        document.querySelectorAll('[data-admin-only]').forEach(function (el) {
          if (!u || u.role !== 'admin') el.style.display = 'none';
        });
        document.querySelectorAll('[data-portal-user]').forEach(function (el) {
          el.textContent = (u.displayName || u.username) + ' · ' + (u.roleName || u.role);
        });
      });
      return true;
    },

    apiGet: function (path) {
      return window.fetch('/sec-api' + path).then(function (r) {
        return r.json().then(function (d) {
          if (!r.ok) throw new Error(d.msg || ('请求失败 ' + r.status));
          return d;
        });
      });
    },
    apiSend: function (path, method, body) {
      return window.fetch('/sec-api' + path, {
        method: method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          if (!r.ok) throw new Error(d.msg || ('请求失败 ' + r.status));
          return d;
        });
      });
    }
  };

  window.SEC_AUTH = SEC_AUTH;
})();