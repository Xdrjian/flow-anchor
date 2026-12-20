/* ============================================
   与管家服务器同步（“流与锚”和“100kg 训练”共用同一份文件）
   ============================================
   原则：应用照旧把数据存在本机，断网时一切照常。这里只负责在有网时
   把“相对上次同步改了什么”发给服务器，并取回服务器那边的变化。

   数据被看成一组记录，每条记录用“种类 + 键”定位，内容是一个对象。
   应用提供两个函数：
     toEntries()            把本机当前数据变成 { "种类\n键": 对象 }
     fromEntries(entries)   把合并后的结果写回本机并刷新界面
   同步时按字段比较，只上传变过的字段，所以两边改了同一条记录的不同字段都会保留。

   没有填服务器地址时，这个文件什么都不做。
*/
window.XzySync = (function () {
    'use strict';

    const CFG_KEY = 'xzy_sync_cfg';
    const BASE_KEY = 'xzy_sync_base';
    const STATUS_KEY = 'xzy_sync_status';
    const SEP = '\n';
    const DEBOUNCE_MS = 1500;
    const INTERVAL_MS = 60000;
    const TIMEOUT_MS = 20000;

    let opts = null;
    let running = false;
    let again = false;
    let timer = null;
    let failures = 0;

    // ---------- 小工具 ----------
    function readJSON(key, fallback) {
        try {
            const v = JSON.parse(localStorage.getItem(key));
            return v == null ? fallback : v;
        } catch (e) { return fallback; }
    }
    function writeJSON(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

    function getConfig() { return readJSON(CFG_KEY, null); }
    function isEnabled() { const c = getConfig(); return !!(c && c.url && c.token); }
    function getBase() { return readJSON(BASE_KEY, { rev: 0, entries: {} }); }
    function getStatus() { return readJSON(STATUS_KEY, { state: isEnabled() ? 'pending' : 'off' }); }

    function setStatus(state, message) {
        const s = { state: state, message: message || '', at: Date.now() };
        if (state === 'ok') s.lastOk = s.at; else s.lastOk = getStatus().lastOk || null;
        writeJSON(STATUS_KEY, s);
        if (opts && opts.onStatus) { try { opts.onStatus(s); } catch (e) {} }
    }

    // 没有这个字段和字段为 null 算作相同（服务器不保存值为 null 的字段）
    function same(a, b) {
        if (a == null && b == null) return true;
        if (a == null || b == null) return false;
        if (typeof a !== typeof b) return false;
        if (typeof a !== 'object') return a === b;
        if (Array.isArray(a) !== Array.isArray(b)) return false;
        if (Array.isArray(a)) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
            return true;
        }
        const keys = new Set(Object.keys(a).concat(Object.keys(b)));
        for (const k of keys) if (!same(a[k], b[k])) return false;
        return true;
    }

    function splitKey(k) {
        const i = k.indexOf(SEP);
        return { scope: k.slice(0, i), key: k.slice(i + 1) };
    }

    // 从 from 变到 to 需要哪些改动
    function diff(from, to) {
        const changes = [];
        for (const k of Object.keys(to)) {
            const id = splitKey(k), now = to[k], before = from[k];
            if (before === undefined) {
                const set = {};
                for (const f of Object.keys(now)) if (now[f] != null) set[f] = now[f];
                changes.push({ scope: id.scope, key: id.key, new: true, set: set });
                continue;
            }
            const set = {};
            let any = false;
            for (const f of new Set(Object.keys(now).concat(Object.keys(before)))) {
                if (!same(now[f], before[f])) { set[f] = now[f] == null ? null : now[f]; any = true; }
            }
            if (any) changes.push({ scope: id.scope, key: id.key, set: set });
        }
        for (const k of Object.keys(from)) {
            if (to[k] === undefined) { const id = splitKey(k); changes.push({ scope: id.scope, key: id.key, delete: true }); }
        }
        return changes;
    }

    // 把一批改动应用到一份记录上，得到新的一份（不改原来的）
    function applyChanges(entries, changes) {
        const out = Object.assign({}, entries);
        for (const c of changes) {
            const k = c.scope + SEP + c.key;
            if (c.delete) { delete out[k]; continue; }
            if (out[k] === undefined && !c.new) continue;      // 这条记录已被另一边删除
            const merged = Object.assign({}, out[k] || {});
            for (const f of Object.keys(c.set)) {
                if (c.set[f] == null) delete merged[f]; else merged[f] = c.set[f];
            }
            out[k] = merged;
        }
        return out;
    }

    function toMap(changed) {
        const out = {};
        for (const c of changed) if (!c.deleted) out[c.scope + SEP + c.key] = c.value;
        return out;
    }

    async function post(cfg, body) {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
        try {
            const res = await fetch(cfg.url.replace(/\/+$/, '') + '/m/' + opts.module + '/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.token },
                body: JSON.stringify(body),
                signal: ctl.signal
            });
            if (!res.ok) {
                const err = new Error('HTTP ' + res.status);
                err.status = res.status;
                throw err;
            }
            return await res.json();
        } finally { clearTimeout(t); }
    }

    // ---------- 一次同步 ----------
    async function syncOnce() {
        const cfg = getConfig();
        let base = getBase();
        const sent = opts.toEntries();
        let resp = await post(cfg, { base_rev: base.rev, changes: diff(base.entries, sent) });
        if (resp.reset) {
            // 服务器的数据被换成了更旧的备份：把本机的全部数据当作新数据重新传上去
            base = { rev: 0, entries: {} };
            resp = await post(cfg, { base_rev: 0, changes: diff({}, sent) });
        }
        const entries = base.rev === 0 ? {} : Object.assign({}, base.entries);
        for (const c of resp.changed) {
            const k = c.scope + SEP + c.key;
            if (c.deleted) delete entries[k]; else entries[k] = c.value;
        }
        writeJSON(BASE_KEY, { rev: resp.rev, entries: entries });

        // 等服务器回复的这段时间里，本机可能又改了东西：把这些改动叠在服务器的结果上
        const now = opts.toEntries();
        const pending = diff(sent, now);
        const target = applyChanges(entries, pending);
        if (diff(now, target).length > 0) opts.fromEntries(target, resp);
        return pending.length > 0 || diff(entries, target).length > 0;
    }

    async function locked(fn) {
        if (navigator.locks && navigator.locks.request) {
            return navigator.locks.request('xzy-sync-' + opts.module, fn);    // 多个窗口不同时同步
        }
        return fn();
    }

    async function syncNow() {
        if (!opts || !isEnabled()) return false;
        if (running) { again = true; return false; }
        running = true;
        clearTimeout(timer);
        setStatus('syncing');
        try {
            let more = await locked(syncOnce);
            for (let i = 0; more && i < 3; i++) more = await locked(syncOnce);
            failures = 0;
            setStatus('ok');
            return true;
        } catch (e) {
            failures++;
            if (e.status === 401) setStatus('auth', '令牌不对');
            else if (e.status) setStatus('error', '服务器返回 ' + e.status);
            else setStatus('offline', '连不上服务器，改动已存在本机，联网后自动上传');
            schedule(Math.min(60000, 5000 * Math.pow(2, failures - 1)));
            return false;
        } finally {
            running = false;
            if (again) { again = false; schedule(DEBOUNCE_MS); }
        }
    }

    function schedule(ms) {
        if (!isEnabled()) return;
        clearTimeout(timer);
        timer = setTimeout(syncNow, ms);
    }

    // 应用每次保存后调用
    function notifyChanged() {
        if (!opts || !isEnabled()) return;
        if (running) { again = true; return; }
        schedule(DEBOUNCE_MS);
    }

    // ---------- 连接与断开 ----------
    // choose(localCount, remoteCount) 在两边都有数据时被调用，返回 'server' | 'merge' | 'cancel'
    async function connect(url, token, choose) {
        const cfg = { url: String(url || '').trim(), token: String(token || '').trim() };
        if (!/^https?:\/\//.test(cfg.url) || !cfg.token) throw new Error('需要服务器地址（以 http 开头）和令牌');
        const remote = await post(cfg, { base_rev: 0, changes: [] });
        const remoteMap = toMap(remote.changed);
        const local = opts.toEntries();
        const count = opts.count || (m => Object.keys(m).length);
        const localCount = count(local), remoteCount = count(remoteMap);
        // 本机没有数据：直接用服务器的（否则本机的默认值会盖掉服务器上的设置）。
        // 服务器没有数据：把本机的传上去。两边都有：让用户选。
        let mode = localCount === 0 ? 'server' : 'merge';
        if (localCount > 0 && remoteCount > 0) mode = await choose(localCount, remoteCount);
        if (mode === 'cancel') return 'cancel';
        if (mode === 'server') {
            if (opts.backup) await opts.backup('连接服务器前');
            writeJSON(BASE_KEY, { rev: remote.rev, entries: remoteMap });
            opts.fromEntries(remoteMap, remote);
        } else {
            writeJSON(BASE_KEY, { rev: 0, entries: {} });
        }
        writeJSON(CFG_KEY, cfg);
        await syncNow();
        return mode;
    }

    function disconnect() {
        clearTimeout(timer);
        localStorage.removeItem(CFG_KEY);
        localStorage.removeItem(BASE_KEY);
        setStatus('off');
    }

    function describe() {
        const s = getStatus();
        const when = s.lastOk ? new Date(s.lastOk).toLocaleString() : '还没有成功过';
        switch (s.state) {
            case 'off': return '未连接：数据只保存在本机';
            case 'ok': return '已同步 · ' + when;
            case 'syncing': return '正在同步…';
            case 'pending': return '等待同步';
            case 'auth': return '令牌不对，请重新设置 · 上次成功：' + when;
            case 'offline': return '离线：改动已存在本机，联网后自动上传 · 上次成功：' + when;
            default: return (s.message || '同步出错') + ' · 上次成功：' + when;
        }
    }

    function init(options) {
        opts = options;
        window.addEventListener('online', () => schedule(500));
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(300); });
        setInterval(() => { if (document.visibilityState === 'visible' && navigator.onLine !== false) syncNow(); }, INTERVAL_MS);
        if (isEnabled()) schedule(300);
    }

    return {
        init: init, connect: connect, disconnect: disconnect, syncNow: syncNow, notifyChanged: notifyChanged,
        isEnabled: isEnabled, getConfig: getConfig, getStatus: getStatus, describe: describe,
        _diff: diff, _apply: applyChanges
    };
})();
