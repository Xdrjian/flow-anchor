/* ============================================
   流与锚 ↔ 管家服务器：数据转换与设置界面
   ============================================
   通用的同步逻辑在 xzy-sync.js。这里只做三件事：
   把本机数据变成一条条记录、把合并结果写回本机、在设置页提供连接入口。
   没有连接服务器时，应用的行为与以前完全一样。
*/
(function () {
    'use strict';

    const NS_AT_KEY = 'fa_northstar_at';    // 每条灯塔语录的加入时间，用来在各设备间保持顺序
    let applyingRemote = false;

    function newUid() {
        if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
        return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }

    // 每条任务和习惯需要一个跨设备不变的标识。旧数据没有，在这里补上。
    function ensureUids() {
        let added = false;
        tasks.concat(habits).forEach(r => { if (!r.uid) { r.uid = newUid(); added = true; } });
        if (added) {
            applyingRemote = true;
            try { saveAll(); } finally { applyingRemote = false; }
        }
    }

    function toEntries() {
        syncIfStale();
        ensureUids();
        const out = {};
        const put = (scope, list) => list.forEach(r => {
            const rec = Object.assign({}, r);
            delete rec.uid;
            out[scope + '\n' + r.uid] = rec;
        });
        put('task', tasks);
        put('habit', habits);

        let at = {};
        try { at = JSON.parse(localStorage.getItem(NS_AT_KEY)) || {}; } catch (e) {}
        let changed = false;
        northStars.forEach((text, i) => {
            if (typeof text !== 'string' || !text) return;
            if (at[text] == null) { at[text] = Date.now() + i; changed = true; }
            out['northstar\n' + text] = { at: at[text] };
        });
        if (changed) localStorage.setItem(NS_AT_KEY, JSON.stringify(at));

        out['app\nlastOpenDate'] = { v: appData.lastOpenDate || null };
        out['app\ntodayNorthStar'] = { v: appData.todayNorthStar || null };
        return out;
    }

    // 原地更新已有的对象，这样界面上正拿着某条任务的地方（例如分拣卡片）不会指向一份过期的副本
    function rebuild(scope, current, entries) {
        const byUid = {};
        current.forEach(r => { byUid[r.uid] = r; });
        const out = [];
        Object.keys(entries).forEach(k => {
            if (k.indexOf(scope + '\n') !== 0) return;
            const uid = k.slice(scope.length + 1);
            const rec = byUid[uid] || {};
            Object.keys(rec).forEach(f => { delete rec[f]; });
            Object.assign(rec, entries[k], { uid: uid });
            out.push(rec);
        });
        return out.sort((a, b) => (a.id || 0) - (b.id || 0));
    }

    function fromEntries(entries, resp) {
        syncIfStale();
        tasks = rebuild('task', tasks, entries);
        tasks.forEach(t => {
            ['effort', 'wakeDate', 'scheduledDate', 'notes'].forEach(f => { if (t[f] === undefined) t[f] = null; });
        });
        habits = rebuild('habit', habits, entries);
        habits.forEach(h => { if (!h.completedDates) h.completedDates = []; });

        const at = {};
        Object.keys(entries).forEach(k => {
            if (k.indexOf('northstar\n') === 0) at[k.slice(10)] = entries[k].at || 0;
        });
        northStars = Object.keys(at).sort((a, b) => at[a] - at[b]);
        localStorage.setItem(NS_AT_KEY, JSON.stringify(at));

        appData = {
            lastOpenDate: (entries['app\nlastOpenDate'] || {}).v || null,
            todayNorthStar: (entries['app\ntodayNorthStar'] || {}).v || null
        };
        const maxId = tasks.concat(habits).reduce((m, r) => Math.max(m, r.id || 0), 0);
        nextId = Math.max(nextId, maxId + 1, (resp && resp.next_id) || 1);

        applyingRemote = true;
        try { saveAll(); } finally { applyingRemote = false; }
        updateInboxBadge();
        if (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)
            && content.contains(document.activeElement)) return;   // 正在页面里打字时不打断，下次刷新自然会更新
        renderPage();
    }

    function count(entries) {
        return Object.keys(entries).filter(k => !k.startsWith('app\n')).length;
    }

    // ---------- 设置页 ----------
    window.serverSyncSettingsHtml = function () {
        const on = XzySync.isEnabled();
        const cfg = XzySync.getConfig() || {};
        return `
        <div class="settings-section">
            <div class="settings-title">🛰️ 管家服务器同步</div>
            <div class="settings-info">
                <div class="info-row"><span id="serverSyncStatus">${XzySync.describe()}</span></div>
                ${on ? `<div class="info-row"><span style="opacity:.6;word-break:break-all">${String(cfg.url).replace(/[&<>"]/g, c => '&#' + c.charCodeAt(0) + ';')}</span></div>` : ''}
            </div>
            ${on ? `
            <div class="settings-item" onclick="serverSyncNow()">
                <span>立即同步</span><span class="settings-arrow">🔄</span>
            </div>
            <div class="settings-item" onclick="serverSyncDisconnect()">
                <span>断开服务器<br><small style="opacity:.6">本机数据保留，之后只存在本机</small></span>
                <span class="settings-arrow">⏏️</span>
            </div>` : `
            <div class="settings-item" onclick="serverSyncConnect()">
                <span>连接服务器<br><small style="opacity:.6">首次连接会把本机现有数据上传</small></span>
                <span class="settings-arrow">🔗</span>
            </div>`}
        </div>`;
    };

    function choose(localCount, remoteCount) {
        if (confirm(`服务器上已经有 ${remoteCount} 条数据，本机也有 ${localCount} 条。\n\n`
            + '按“确定”：以服务器为准，本机换成服务器上的数据（本机现有数据会先存一个检查点）。\n'
            + '按“取消”：看其他选项。')) return 'server';
        if (confirm('要把本机的数据合并上传到服务器吗？\n\n'
            + '两边内容相同的任务会各保留一份，出现重复。只有确定服务器上缺少本机这些数据时才这样做。\n\n'
            + '按“确定”：合并上传。\n按“取消”：不连接，什么都不改。')) return 'merge';
        return 'cancel';
    }

    async function doConnect(url, token) {
        try {
            const mode = await XzySync.connect(url, token, choose);
            if (mode === 'cancel') showToast('已取消，没有连接服务器');
            else showToast('✓ 已连接服务器');
        } catch (e) {
            showToast(e.status === 401 ? '❌ 令牌不对' : '❌ 连不上服务器：' + (e.message || e));
        }
        if (currentPage === 'settings') renderSettings();
    }

    window.serverSyncConnect = function () {
        const url = prompt('管家服务器的地址（例如 https://xzy.example.com）：', (XzySync.getConfig() || {}).url || '');
        if (!url) return;
        const token = prompt('令牌（在服务器上运行 cat /var/lib/xzy/web_token 可以看到）：');
        if (!token) return;
        doConnect(url, token);
    };

    window.serverSyncNow = async function () {
        const ok = await XzySync.syncNow();
        showToast(ok ? '✓ 已同步' : '⚠️ ' + XzySync.describe());
        if (currentPage === 'settings') renderSettings();
    };

    window.serverSyncDisconnect = function () {
        if (!confirm('断开后，这台设备上的改动不再上传，管家也看不到。本机数据会保留。\n\n确定断开吗？')) return;
        XzySync.disconnect();
        renderSettings();
    };

    // 每次保存后通知同步（由 script.js 的 saveAll 调用）
    window.serverSyncNotify = function () {
        if (!applyingRemote) XzySync.notifyChanged();
    };

    XzySync.init({
        module: 'todo',
        toEntries: toEntries,
        fromEntries: fromEntries,
        count: count,
        backup: () => saveSnapshot('manual', currentStoredData()),
        onStatus: () => {
            const el = document.getElementById('serverSyncStatus');
            if (el) el.textContent = XzySync.describe();
        }
    });

    // 一键配置：打开 …/flow-anchor/#xzy-sync=<地址>|<令牌> 即可连接，省得在手机上手输
    const m = /^#xzy-sync=(.+)$/.exec(location.hash);
    if (m) {
        const parts = decodeURIComponent(m[1]).split('|');
        history.replaceState(null, '', location.pathname + location.search);
        if (parts.length === 2 && !XzySync.isEnabled()) doConnect(parts[0], parts[1]);
    }
})();
