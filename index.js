// Ledger: SillyTavern extension. Long-term RP memory kept outside the chat output.
// State = pure replay of the commands stored on AI messages. No build step, no deps.

const MODULE = 'ledger';
const MAX_VERSIONS = 5;
const ID_RE = /^[a-z0-9_]{1,24}$/;
const ROLES = ['system', 'user', 'assistant'];

const clone = (o) => JSON.parse(JSON.stringify(o));
const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oneLine = (t) => String(t ?? '').replace(/\s*\n\s*/g, ' ').trim();
const int = (v, def, min) => { v = parseInt(v, 10); return Number.isFinite(v) && v >= min ? v : def; };
const toast = (type, msg) => window.toastr?.[type]?.(msg, 'Ledger');

const DEFAULT_DEF = {
    globalPrompt: 'Long-term story memory. One short line per entry. Never repeat what is already stored. Remove entries that are finished or no longer true.',
    blocks: [
        { id: 'quests', type: 'list', description: 'Active quests and goals with status. Remove when done or failed.', maxItems: 10 },
        { id: 'threads', type: 'list', description: 'Open plot threads: threats, mysteries, promises, debts.', maxItems: 10 },
        { id: 'loot', type: 'list', description: 'Notable items the player owns. Skip trivia.', maxItems: 15 },
        { id: 'outfit', type: 'text', description: 'What the player character currently wears and holds. Rewrite the whole value when it changes.' },
    ],
    applyDepth: 0,
    injectDepth: 4,
    injectRole: 'system',
    prefix: '@',
    tag: 'mem',
    wrapTag: 'memory',
};

// ───────────────────────────── definitions ─────────────────────────────

function normalizeDef(d) {
    d = d && typeof d === 'object' ? d : {};
    const out = {
        globalPrompt: typeof d.globalPrompt === 'string' ? d.globalPrompt : '',
        blocks: [],
        applyDepth: int(d.applyDepth, 0, 0),
        injectDepth: int(d.injectDepth, 4, 0),
        injectRole: ROLES.includes(d.injectRole) ? d.injectRole : 'system',
        prefix: typeof d.prefix === 'string' && d.prefix.trim() ? d.prefix.trim() : '@',
        tag: /^[a-z0-9_-]{1,24}$/i.test(d.tag || '') ? d.tag : 'mem',
        wrapTag: /^[a-z0-9_-]{1,24}$/i.test(d.wrapTag || '') ? d.wrapTag : 'memory',
    };
    if (out.wrapTag.toLowerCase() === out.tag.toLowerCase()) out.wrapTag = out.tag.toLowerCase() === 'memory' ? 'ledger_state' : 'memory';
    const seen = new Set();
    for (const b of Array.isArray(d.blocks) ? d.blocks : []) {
        const id = String(b?.id ?? '').toLowerCase();
        if (!ID_RE.test(id) || seen.has(id)) continue;
        seen.add(id);
        const blk = { id, type: b.type === 'list' ? 'list' : 'text', description: String(b.description ?? '') };
        if (blk.type === 'list') blk.maxItems = int(b.maxItems, 15, 0);
        out.blocks.push(blk);
    }
    return out;
}

// ───────────────────────────── storage ─────────────────────────────

function settings() {
    const store = ctx().extensionSettings;
    const s = (store[MODULE] ??= {});
    s.enabled ??= true;
    if (!s.presets || !Object.keys(s.presets).length) s.presets = { Default: normalizeDef(DEFAULT_DEF) };
    if (!s.presets[s.defaultPreset]) s.defaultPreset = Object.keys(s.presets)[0];
    s.ui ??= { visible: false, x: null, y: 80, w: 340, h: 480 };
    return s;
}
const saveSettings = () => ctx().saveSettingsDebounced();
const presetDef = () => normalizeDef(settings().presets[settings().defaultPreset]);

let draft = null; // used only when no chat is open
function getDef() {
    const m = ctx().chatMetadata;
    if (m?.ledger?.def) return m.ledger.def;
    return (draft ??= presetDef());
}
function replaceDef(d) {
    const c = ctx();
    if (c.chatId && c.chatMetadata) {
        c.chatMetadata.ledger ??= { initialOps: [] };
        c.chatMetadata.ledger.def = d;
    } else draft = d;
    persistSoon();
}
let saveT;
function persistSoon() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { const c = ctx(); if (c.chatId) c.saveMetadata?.(); }, 400);
}

function setLedger(msg, data) {
    msg.extra ??= {};
    msg.extra.ledger = data;
    const si = msg.swipe_info?.[msg.swipe_id];
    if (si) { si.extra ??= {}; si.extra.ledger = clone(data); }
}

// ───────────────────────────── command protocol ─────────────────────────────

function extractTags(text, tag) {
    const t = esc(tag);
    const re = new RegExp(`<${t}>([\\s\\S]*?)(?:</${t}>|$)`, 'gi');
    const parts = [];
    let found = false;
    const stripped = String(text ?? '').replace(re, (_, body) => { found = true; parts.push(body.trim()); return ''; });
    return { found, raw: parts.join('\n'), text: stripped.replace(/\s+$/, '') };
}

function finishCmd(c) {
    const tk = c.head.trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
    const [verb, block] = tk;
    if (!['set', 'add', 'del'].includes(verb) || !block) return null;
    const ids = tk.slice(2).map((x) => parseInt(x, 10)).filter(Number.isInteger);
    return { verb, block, ids, text: c.text == null ? null : c.text.trim() };
}

function parseCommands(raw, def) {
    const out = [];
    const px = def.prefix || '@';
    let cur = null;
    const flush = () => { if (cur) { const c = finishCmd(cur); if (c) out.push(c); } cur = null; };
    for (const line of String(raw ?? '').split(/\r?\n/)) {
        const t = line.trimStart();
        if (t.startsWith(px)) {
            flush();
            const body = t.slice(px.length);
            const i = body.indexOf(':');
            cur = i < 0 ? { head: body, text: null } : { head: body.slice(0, i), text: body.slice(i + 1) };
        } else if (cur && cur.text !== null) cur.text += '\n' + line;
    }
    flush();
    return out;
}

// ───────────────────────────── state (replay) ─────────────────────────────

function emptyState(def) {
    const s = {};
    for (const b of def.blocks) {
        s[b.id] = b.type === 'list'
            ? { type: 'list', items: [], next: 1, max: b.maxItems ?? 15 }
            : { type: 'text', value: '' };
    }
    return s;
}

// cmd: {verb: set|add|del|replace, block, ids?, text?, value?}. Never throws on junk.
function applyCmd(state, c) {
    const b = state?.[c?.block];
    if (!b) return;
    if (c.verb === 'replace') {
        if (b.type === 'text' && typeof c.value === 'string') b.value = c.value;
        else if (b.type === 'list' && Array.isArray(c.value)) {
            b.items = c.value.map((x) => ({ id: x.id, text: oneLine(x.text) }));
            for (const x of b.items) b.next = Math.max(b.next, x.id + 1);
        }
        return;
    }
    if (b.type === 'text') {
        if (c.verb === 'del') b.value = '';
        else if (c.text != null) b.value = String(c.text).trim();
        return;
    }
    const ids = c.ids ?? [];
    if (c.verb === 'add') {
        const t = oneLine(c.text);
        if (!t || (b.max > 0 && b.items.length >= b.max)) return;
        b.items.push({ id: b.next++, text: t });
    } else if (c.verb === 'set') {
        const t = oneLine(c.text);
        const it = b.items.find((x) => x.id === ids[0]);
        if (it && t) it.text = t;
    } else if (c.verb === 'del') {
        b.items = b.items.filter((x) => !ids.includes(x.id));
    }
}

const isAI = (m) => m && !m.is_user;

function supplierIndex(chat, applyDepth) {
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat.length - 1 - i < applyDepth) continue;
        if (isAI(chat[i])) return i;
    }
    return -1;
}

function computeState(def, chat, opts = {}) {
    const applyDepth = opts.applyDepth ?? def.applyDepth;
    const initialOps = opts.initialOps ?? ctx().chatMetadata?.ledger?.initialOps ?? [];
    const state = emptyState(def);
    const versions = {};
    const sig = (b) => b.type === 'list' ? b.items.map((i) => `${i.id}:${i.text}`).join('\n') : b.value;
    const record = () => {
        for (const id of Object.keys(state)) {
            const b = state[id];
            const s = sig(b);
            const arr = (versions[id] ??= []);
            if (!arr.length || arr[arr.length - 1].sig !== s) {
                arr.push({ sig: s, value: b.type === 'list' ? b.items.map((i) => ({ ...i })) : b.value });
            }
        }
    };
    for (const op of initialOps) applyCmd(state, op);
    record();
    const n = chat.length;
    for (let i = 0; i < n; i++) {
        const m = chat[i];
        if (!isAI(m) || n - 1 - i < applyDepth) continue;
        if (opts.excludeLast && i === n - 1) continue;
        const L = m.extra?.ledger;
        if (!L) continue;
        if (L.raw) for (const c of parseCommands(L.raw, def)) applyCmd(state, c);
        for (const op of L.ops ?? []) applyCmd(state, op);
        record();
    }
    return { state, versions };
}

function pendingCount(def, chat) {
    let k = 0;
    const n = chat.length;
    for (let i = 0; i < n; i++) {
        if (isAI(chat[i]) && n - 1 - i < def.applyDepth && chat[i].extra?.ledger?.raw) {
            k += parseCommands(chat[i].extra.ledger.raw, def).length;
        }
    }
    return k;
}

// ───────────────────────────── prompt injection ─────────────────────────────

function buildInjection(state, def) {
    if (!def.blocks.length) return '';
    const px = def.prefix;
    const L = [
        `<${def.wrapTag}>`,
        `After your reply, update memory inside <${def.tag}></${def.tag}>. Write only what changed; omit unchanged blocks.`,
        `Commands start a line with ${px} . Ids refer to the numbers shown below.`,
    ];
    if (def.globalPrompt.trim()) L.push(def.globalPrompt.trim());
    for (const b of def.blocks) {
        const s = state[b.id];
        const desc = b.description.trim() ? ' ' + b.description.trim() : '';
        L.push('');
        if (b.type === 'list') {
            const cap = b.maxItems > 0 ? `${s.items.length}/${b.maxItems}` : `${s.items.length}`;
            L.push(`[${b.id}] (list, ${cap})${desc}`);
            L.push(`  ${px}add ${b.id}: <text> | ${px}set ${b.id} <id>: <text> | ${px}del ${b.id} <id>`);
            if (!s.items.length) L.push('  (empty)');
            for (const it of s.items) L.push(`  [${it.id}] ${it.text}`);
        } else {
            L.push(`[${b.id}] (text)${desc}`);
            L.push(`  ${px}set ${b.id}: <text>`);
            if (!s.value) L.push('  (empty)');
            else for (const line of s.value.split('\n')) L.push('  ' + line);
        }
    }
    L.push(`</${def.wrapTag}>`);
    return L.join('\n');
}

let generating = false;
let lastType = null;

function updateInjection(genType) {
    const c = ctx();
    const S = settings();
    const def = getDef();
    const pos = c.extension_prompt_types?.IN_CHAT ?? 1;
    const role = c.extension_prompt_roles?.[def.injectRole.toUpperCase()] ?? { system: 0, user: 1, assistant: 2 }[def.injectRole];
    let text = '';
    if (S.enabled && genType !== 'quiet' && genType !== 'impersonate') {
        const excludeLast = ['swipe', 'regenerate', 'continue'].includes(genType);
        text = buildInjection(computeState(def, c.chat, { excludeLast }).state, def);
    }
    c.setExtensionPrompt(MODULE, text, pos, def.injectDepth, false, role);
}

// ───────────────────────────── events ─────────────────────────────

function setMessageText(mesId, msg, text) {
    msg.mes = text;
    if (Array.isArray(msg.swipes) && msg.swipes[msg.swipe_id] !== undefined) msg.swipes[msg.swipe_id] = text;
    ctx().updateMessageBlock?.(mesId, msg);
}

function onReceived(mesId, type) {
    if (!settings().enabled || type === 'quiet' || type === 'impersonate') return;
    const c = ctx();
    const msg = c.chat[mesId];
    if (!isAI(msg)) return;
    const t = extractTags(msg.mes, getDef().tag);
    const prev = msg.extra?.ledger;
    if (t.found || type === 'swipe' || type === 'regenerate') {
        let raw = t.raw;
        let ops = [];
        if (type === 'continue' && prev) { raw = [prev.raw, t.raw].filter(Boolean).join('\n'); ops = prev.ops ?? []; }
        setLedger(msg, { raw, ops });
    }
    if (t.found) { setMessageText(mesId, msg, t.text); c.saveChat?.(); }
    scheduleRefresh();
}

function onEdited(mesId) {
    if (!settings().enabled) return;
    const c = ctx();
    const msg = c.chat[mesId];
    if (!isAI(msg)) return;
    const t = extractTags(msg.mes, getDef().tag);
    if (t.found) {
        setLedger(msg, { raw: t.raw, ops: msg.extra?.ledger?.ops ?? [] });
        setMessageText(mesId, msg, t.text);
        c.saveChat?.();
    }
    scheduleRefresh();
}

function onChatChanged() {
    generating = false;
    draft = null;
    const c = ctx();
    if (c.chatId && c.chatMetadata) {
        const m = c.chatMetadata;
        m.ledger ??= {};
        const fresh = !m.ledger.def;
        m.ledger.def = normalizeDef(m.ledger.def ?? presetDef());
        m.ledger.initialOps ??= [];
        if (fresh) persistSoon();
    }
    if (modalEl) renderSettings();
    scheduleRefresh();
}

let refreshT;
function scheduleRefresh() { clearTimeout(refreshT); refreshT = setTimeout(refreshAll, 50); }
function refreshAll() {
    try {
        renderOverlay();
        updateInjection(generating ? lastType : null);
    } catch (e) { console.error('[Ledger]', e); }
}

// manual edits: written as ops onto the message that currently supplies the state
function addManualOp(op) {
    const c = ctx();
    const def = getDef();
    const i = supplierIndex(c.chat, def.applyDepth);
    if (i >= 0) {
        const msg = c.chat[i];
        const prev = msg.extra?.ledger ?? { raw: '', ops: [] };
        setLedger(msg, { raw: prev.raw ?? '', ops: [...(prev.ops ?? []), op] });
        c.saveChat?.();
    } else if (c.chatMetadata) {
        c.chatMetadata.ledger ??= { initialOps: [] };
        (c.chatMetadata.ledger.initialOps ??= []).push(op);
        persistSoon();
    }
    refreshAll();
}

// ───────────────────────────── tiny DOM helper ─────────────────────────────

function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k in el) { try { el[k] = v; } catch { el.setAttribute(k, v); } }
        else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
}
const fit = (ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
function autosize(ta) { ta.addEventListener('input', () => fit(ta)); requestAnimationFrame(() => fit(ta)); }

async function askName(title, def = '') {
    const c = ctx();
    if (c.callGenericPopup) {
        const r = await c.callGenericPopup(title, c.POPUP_TYPE?.INPUT ?? 3, def);
        return typeof r === 'string' && r.trim() ? r.trim() : null;
    }
    return prompt(title, def)?.trim() || null;
}
async function askConfirm(text) {
    const c = ctx();
    if (c.callGenericPopup) {
        const r = await c.callGenericPopup(text, c.POPUP_TYPE?.CONFIRM ?? 2);
        return r === (c.POPUP_RESULT?.AFFIRMATIVE ?? 1) || r === true;
    }
    return confirm(text);
}

// ───────────────────────────── overlay ─────────────────────────────

let overlayEl = null;
let pendingRender = false;
const verIdx = {};

function buildOverlay() {
    const S = settings();
    const header = h('div', { class: 'ledger-head' },
        h('span', { class: 'ledger-title', text: 'Ledger' }),
        h('span', { class: 'ledger-badge', title: 'Commands waiting for apply depth' }),
        h('button', { class: 'ledger-btn fa-solid fa-gear', title: 'Settings', onclick: openSettings }),
        h('button', { class: 'ledger-btn fa-solid fa-xmark', title: 'Hide', onclick: () => toggleOverlay(false) }),
    );
    overlayEl = h('div', { class: 'ledger-overlay' }, header, h('div', { class: 'ledger-body' }));
    overlayEl.style.width = (S.ui.w ?? 340) + 'px';
    overlayEl.style.height = (S.ui.h ?? 480) + 'px';
    overlayEl.style.top = (S.ui.y ?? 80) + 'px';
    overlayEl.style.left = (S.ui.x ?? Math.max(0, innerWidth - (S.ui.w ?? 340) - 20)) + 'px';
    document.body.append(overlayEl);

    header.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const r = overlayEl.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top;
        header.setPointerCapture(e.pointerId);
        const move = (ev) => {
            overlayEl.style.left = Math.min(Math.max(0, ev.clientX - dx), innerWidth - 60) + 'px';
            overlayEl.style.top = Math.min(Math.max(0, ev.clientY - dy), innerHeight - 40) + 'px';
        };
        const up = () => {
            header.removeEventListener('pointermove', move);
            header.removeEventListener('pointerup', up);
            S.ui.x = parseInt(overlayEl.style.left, 10);
            S.ui.y = parseInt(overlayEl.style.top, 10);
            saveSettings();
        };
        header.addEventListener('pointermove', move);
        header.addEventListener('pointerup', up);
    });

    let rt;
    new ResizeObserver(() => {
        if (!S.ui.visible) return;
        clearTimeout(rt);
        rt = setTimeout(() => { S.ui.w = overlayEl.offsetWidth; S.ui.h = overlayEl.offsetHeight; saveSettings(); }, 300);
    }).observe(overlayEl);

    overlayEl.addEventListener('focusout', () => setTimeout(() => { if (pendingRender) renderOverlay(); }, 80));
}

function toggleOverlay(force) {
    const S = settings();
    S.ui.visible = force ?? !S.ui.visible;
    saveSettings();
    renderOverlay();
}

function renderOverlay() {
    if (!overlayEl) return;
    const S = settings();
    overlayEl.style.display = S.ui.visible ? 'flex' : 'none';
    if (!S.ui.visible) return;
    const ae = document.activeElement;
    if (overlayEl.contains(ae) && /^(TEXTAREA|INPUT)$/.test(ae.tagName)) { pendingRender = true; return; }
    pendingRender = false;

    const c = ctx();
    const def = getDef();
    const { state, versions } = computeState(def, c.chat ?? []);
    const body = overlayEl.querySelector('.ledger-body');
    const scroll = body.scrollTop;
    body.replaceChildren();
    if (!def.blocks.length) body.append(h('div', { class: 'ledger-empty', text: 'No blocks yet. Open settings and add some.' }));
    for (const b of def.blocks) body.append(renderCard(b, state[b.id], versions[b.id] ?? []));
    body.scrollTop = scroll;

    const badge = overlayEl.querySelector('.ledger-badge');
    const p = def.applyDepth > 0 ? pendingCount(def, c.chat ?? []) : 0;
    badge.textContent = p ? `${p} pending` : '';
    badge.style.display = p ? '' : 'none';
}

function renderCard(b, st, vers) {
    const list = vers.slice(-MAX_VERSIONS).reverse(); // newest first
    const idx = Math.min(verIdx[b.id] ?? 0, Math.max(list.length - 1, 0));
    verIdx[b.id] = idx;
    const cur = list[idx];
    const editable = idx === 0;

    const nav = h('div', { class: 'ledger-nav' },
        h('button', { class: 'ledger-btn fa-solid fa-chevron-left', title: 'Older', disabled: idx >= list.length - 1, onclick: () => { verIdx[b.id] = idx + 1; renderOverlay(); } }),
        h('span', { class: 'ledger-count', text: `${list.length ? idx + 1 : 1}/${Math.max(list.length, 1)}` }),
        h('button', { class: 'ledger-btn fa-solid fa-chevron-right', title: 'Newer', disabled: idx === 0, onclick: () => { verIdx[b.id] = idx - 1; renderOverlay(); } }),
    );
    const head = h('div', { class: 'ledger-card-head' },
        h('span', { class: 'ledger-card-title', text: b.id, title: b.description }),
        h('span', { class: 'ledger-type', text: b.type }),
        nav,
        !editable && h('button', {
            class: 'ledger-restore menu_button', text: 'Restore',
            onclick: () => { addManualOp({ verb: 'replace', block: b.id, value: cur.value }); verIdx[b.id] = 0; renderOverlay(); },
        }),
    );

    let content;
    if (b.type === 'text') {
        const ta = h('textarea', { class: 'ledger-text text_pole', rows: 1, value: cur ? cur.value : '', disabled: !editable, placeholder: '(empty)' });
        autosize(ta);
        ta.addEventListener('blur', () => {
            const v = ta.value.trim();
            if (v === st.value) return;
            addManualOp(v ? { verb: 'set', block: b.id, text: v } : { verb: 'del', block: b.id });
        });
        content = ta;
    } else {
        content = renderList(b, cur ? cur.value : [], st, editable);
    }
    return h('div', { class: 'ledger-card' }, head, content);
}

function renderList(b, items, st, editable) {
    const wrap = h('div', { class: 'ledger-list' });
    const row = (it) => {
        const ta = h('textarea', { class: 'ledger-item text_pole', rows: 1, value: it.text, disabled: !editable });
        autosize(ta);
        ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ta.blur(); } });
        ta.addEventListener('blur', () => {
            const v = oneLine(ta.value);
            if (v === it.text) return;
            addManualOp(v ? { verb: 'set', block: b.id, ids: [it.id], text: v } : { verb: 'del', block: b.id, ids: [it.id] });
        });
        return h('div', { class: 'ledger-row' },
            h('span', { class: 'ledger-id', text: it.id }), ta,
            editable && h('button', { class: 'ledger-btn fa-solid fa-xmark', title: 'Delete', onclick: () => addManualOp({ verb: 'del', block: b.id, ids: [it.id] }) }),
        );
    };
    for (const it of items) wrap.append(row(it));
    if (editable) {
        wrap.append(h('button', {
            class: 'ledger-add menu_button fa-solid fa-plus', title: 'Add item',
            onclick: (e) => {
                const ta = h('textarea', { class: 'ledger-item text_pole', rows: 1, placeholder: 'New item' });
                const r = h('div', { class: 'ledger-row' }, h('span', { class: 'ledger-id', text: '+' }), ta);
                e.currentTarget.before(r);
                let done = false;
                const commit = () => {
                    if (done) return;
                    done = true;
                    const v = oneLine(ta.value);
                    if (v) addManualOp({ verb: 'add', block: b.id, text: v }); else r.remove();
                };
                ta.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ta.blur(); } });
                ta.addEventListener('blur', commit);
                ta.focus();
            },
        }));
    }
    return wrap;
}

// ───────────────────────────── settings window ─────────────────────────────

let modalEl = null;
let selPreset = null;

function openSettings() {
    if (modalEl) return;
    modalEl = h('div', { class: 'ledger-backdrop', onmousedown: (e) => { if (e.target === modalEl) closeSettings(); } }, h('div', { class: 'ledger-modal' }));
    document.body.append(modalEl);
    renderSettings();
}
function closeSettings() { modalEl?.remove(); modalEl = null; }

function touch() { persistSoon(); scheduleRefresh(); }

function renderSettings() {
    if (!modalEl) return;
    const box = modalEl.querySelector('.ledger-modal');
    const scroll = box.scrollTop;
    const S = settings();
    const def = getDef();
    const rerender = () => renderSettings();

    const num = (label, key, min) => h('label', { class: 'ledger-field' }, label,
        h('input', { class: 'text_pole', type: 'number', min, value: def[key], onchange: (e) => { def[key] = int(e.target.value, def[key], min); e.target.value = def[key]; touch(); } }));
    const txt = (label, key, valid) => h('label', { class: 'ledger-field' }, label,
        h('input', { class: 'text_pole', type: 'text', value: def[key], onchange: (e) => { const v = e.target.value.trim(); if (valid(v)) def[key] = v; e.target.value = def[key]; touch(); } }));

    const general = h('div', { class: 'ledger-section' },
        h('h4', { text: 'General' }),
        h('label', { class: 'checkbox_label' }, h('input', { type: 'checkbox', checked: S.enabled, onchange: (e) => { S.enabled = e.target.checked; saveSettings(); touch(); } }), h('span', { text: 'Enabled' })),
        h('div', { class: 'ledger-grid' },
            num('Apply depth', 'applyDepth', 0),
            num('Inject depth', 'injectDepth', 0),
            h('label', { class: 'ledger-field' }, 'Inject role',
                h('select', { class: 'text_pole', onchange: (e) => { def.injectRole = e.target.value; touch(); } }, ROLES.map((r) => h('option', { value: r, text: r, selected: r === def.injectRole })))),
            txt('Command prefix', 'prefix', (v) => v.length > 0),
            txt('Tag name (model writes commands in it)', 'tag', (v) => /^[a-z0-9_-]{1,24}$/i.test(v) && v.toLowerCase() !== def.wrapTag.toLowerCase()),
            txt('Injected block tag (wrapper in prompt)', 'wrapTag', (v) => /^[a-z0-9_-]{1,24}$/i.test(v) && v.toLowerCase() !== def.tag.toLowerCase()),
        ),
    );

    const gp = h('div', { class: 'ledger-section' }, h('h4', { text: 'Global prompt' }),
        h('textarea', { class: 'text_pole', rows: 4, value: def.globalPrompt, oninput: (e) => { def.globalPrompt = e.target.value; touch(); } }));

    const blocks = h('div', { class: 'ledger-section' }, h('h4', { text: 'Blocks' }));
    def.blocks.forEach((b, i) => {
        const move = (d) => { const j = i + d; if (j < 0 || j >= def.blocks.length) return; [def.blocks[i], def.blocks[j]] = [def.blocks[j], def.blocks[i]]; touch(); rerender(); };
        blocks.append(h('div', { class: 'ledger-bcard' },
            h('div', { class: 'ledger-bhead' },
                h('b', { text: b.id }),
                h('select', { class: 'text_pole', onchange: (e) => { b.type = e.target.value; if (b.type === 'list') b.maxItems ??= 15; else delete b.maxItems; touch(); rerender(); } },
                    ['text', 'list'].map((t) => h('option', { value: t, text: t, selected: t === b.type }))),
                b.type === 'list' && h('label', { class: 'ledger-inline' }, 'max',
                    h('input', { class: 'text_pole ledger-max', type: 'number', min: 0, value: b.maxItems, title: '0 = unlimited', onchange: (e) => { b.maxItems = int(e.target.value, 15, 0); touch(); } })),
                h('span', { class: 'ledger-spacer' }),
                h('button', { class: 'ledger-btn fa-solid fa-arrow-up', title: 'Move up', onclick: () => move(-1) }),
                h('button', { class: 'ledger-btn fa-solid fa-arrow-down', title: 'Move down', onclick: () => move(1) }),
                h('button', { class: 'ledger-btn fa-solid fa-trash', title: 'Delete', onclick: async () => { if (await askConfirm(`Delete block "${b.id}"? Its data is hidden, not erased.`)) { def.blocks.splice(i, 1); touch(); rerender(); } } }),
            ),
            h('textarea', { class: 'text_pole', rows: 2, placeholder: 'Description for the model: what belongs here, update rules', value: b.description, oninput: (e) => { b.description = e.target.value; touch(); } }),
        ));
    });
    blocks.append(h('button', {
        class: 'menu_button', text: 'Add block',
        onclick: async () => {
            const id = (await askName('Block id (a-z, 0-9, _; max 24; cannot be renamed later)'))?.toLowerCase();
            if (!id) return;
            if (!ID_RE.test(id)) return toast('error', 'Bad id. Use a-z, 0-9 and _ (1 to 24 chars).');
            if (def.blocks.some((x) => x.id === id)) return toast('error', 'That id already exists.');
            def.blocks.push({ id, type: 'list', description: '', maxItems: 15 });
            touch(); rerender();
        },
    }));

    box.replaceChildren(
        h('div', { class: 'ledger-mhead' }, h('h3', { text: 'Ledger settings' }), h('button', { class: 'ledger-btn fa-solid fa-xmark', onclick: closeSettings })),
        general, gp, blocks, presetBar(def, S, rerender),
        h('div', { class: 'ledger-section' }, h('button', { class: 'menu_button', text: 'Preview prompt', onclick: showPreview })),
    );
    box.scrollTop = scroll;
}

function presetBar(def, S, rerender) {
    if (!selPreset || !S.presets[selPreset]) selPreset = S.defaultPreset;
    const names = Object.keys(S.presets);
    const sel = h('select', { class: 'text_pole', onchange: () => { selPreset = sel.value; } },
        names.map((n) => h('option', { value: n, selected: n === selPreset, text: n + (n === S.defaultPreset ? ' ★' : '') })));
    const btn = (text, fn, title) => h('button', { class: 'menu_button', text, title, onclick: fn });
    const file = h('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
    file.addEventListener('change', async () => {
        try {
            const j = JSON.parse(await file.files[0].text());
            const d = normalizeDef(j.definition ?? j);
            let name = String(j.name || file.files[0].name.replace(/\.json$/i, '')).trim() || 'Imported';
            while (S.presets[name]) name += ' (2)';
            S.presets[name] = d; selPreset = name; saveSettings(); rerender(); toast('success', `Imported "${name}"`);
        } catch { toast('error', 'Import failed: not a valid preset JSON.'); }
        file.value = '';
    });
    return h('div', { class: 'ledger-section' }, h('h4', { text: 'Presets' }), sel,
        h('div', { class: 'ledger-btnrow' },
            btn('Load into chat', () => { replaceDef(normalizeDef(S.presets[selPreset])); rerender(); scheduleRefresh(); }, 'Replaces this chat\'s definition'),
            btn('Save', () => { S.presets[selPreset] = normalizeDef(def); saveSettings(); toast('success', `Saved "${selPreset}"`); }, 'Overwrite selected preset with this chat\'s definition'),
            btn('Save as new', async () => {
                const name = await askName('Preset name');
                if (!name) return;
                if (S.presets[name] && !(await askConfirm(`Overwrite "${name}"?`))) return;
                S.presets[name] = normalizeDef(def); selPreset = name; saveSettings(); rerender();
            }),
            btn('Delete', async () => {
                if (names.length <= 1) return toast('error', 'Keep at least one preset.');
                if (!(await askConfirm(`Delete preset "${selPreset}"?`))) return;
                delete S.presets[selPreset];
                if (S.defaultPreset === selPreset) S.defaultPreset = Object.keys(S.presets)[0];
                selPreset = S.defaultPreset; saveSettings(); rerender();
            }),
            btn('Set as default', () => { S.defaultPreset = selPreset; saveSettings(); rerender(); }, 'Used for new chats'),
            btn('Import JSON', () => file.click()),
            btn('Export JSON', () => {
                const out = JSON.stringify({ ledger_preset: 1, name: selPreset, definition: normalizeDef(S.presets[selPreset]) }, null, 2);
                const a = h('a', { href: URL.createObjectURL(new Blob([out], { type: 'application/json' })), download: `${selPreset}.json` });
                a.click(); URL.revokeObjectURL(a.href);
            }),
            file,
        ));
}

function showPreview() {
    const def = getDef();
    const text = buildInjection(computeState(def, ctx().chat ?? []).state, def) || '(nothing: no blocks defined)';
    const bd = h('div', { class: 'ledger-backdrop ledger-top', onmousedown: (e) => { if (e.target === bd) bd.remove(); } },
        h('div', { class: 'ledger-modal' },
            h('div', { class: 'ledger-mhead' }, h('h3', { text: 'Injected prompt' }), h('button', { class: 'ledger-btn fa-solid fa-xmark', onclick: () => bd.remove() })),
            h('pre', { class: 'ledger-pre', text })));
    document.body.append(bd);
}

// ───────────────────────────── init ─────────────────────────────

function buildDrawer() {
    const S = settings();
    const drawer = h('div', { class: 'inline-drawer' },
        h('div', { class: 'inline-drawer-toggle inline-drawer-header' }, h('b', { text: 'Ledger' }), h('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        h('div', { class: 'inline-drawer-content' },
            h('label', { class: 'checkbox_label' }, h('input', { type: 'checkbox', checked: S.enabled, onchange: (e) => { S.enabled = e.target.checked; saveSettings(); scheduleRefresh(); } }), h('span', { text: 'Enabled' })),
            h('div', { class: 'ledger-btnrow' },
                h('button', { class: 'menu_button', text: 'Open settings', onclick: openSettings }),
                h('button', { class: 'menu_button', text: 'Show / hide overlay', onclick: () => toggleOverlay() }))));
    (document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings'))?.append(drawer);

    const menu = document.getElementById('extensionsMenu');
    if (menu) {
        menu.append(h('div', { id: 'ledger_wand', class: 'list-group-item flex-container flexGap5', onclick: () => toggleOverlay() },
            h('div', { class: 'fa-solid fa-book extensionsMenuExtensionButton' }), 'Ledger'));
    }
}

function registerSlash() {
    const c = ctx();
    const cb = () => { toggleOverlay(); return ''; };
    try {
        if (c.SlashCommandParser && c.SlashCommand) {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({ name: 'ledger', callback: cb, helpString: 'Show or hide the Ledger overlay' }));
        } else c.registerSlashCommand?.('ledger', cb, [], 'Show or hide the Ledger overlay', true, true);
    } catch (e) { console.warn('[Ledger] slash command not registered', e); }
}

function init() {
    const { eventSource, event_types: ev } = ctx();
    settings();
    buildDrawer();
    buildOverlay();
    registerSlash();
    eventSource.on(ev.CHAT_CHANGED, onChatChanged);
    eventSource.on(ev.GENERATION_STARTED, (type) => { generating = true; lastType = type ?? 'normal'; updateInjection(lastType); });
    for (const e of ['GENERATION_ENDED', 'GENERATION_STOPPED']) if (ev[e]) eventSource.on(ev[e], () => { generating = false; scheduleRefresh(); });
    eventSource.on(ev.MESSAGE_RECEIVED, onReceived);
    eventSource.on(ev.MESSAGE_EDITED, onEdited);
    for (const e of ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_SENT', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED']) {
        if (ev[e]) eventSource.on(ev[e], scheduleRefresh);
    }
    onChatChanged();
}

if (typeof jQuery === 'function') jQuery(init);

export const __test = { normalizeDef, extractTags, parseCommands, computeState, buildInjection, applyCmd, supplierIndex, DEFAULT_DEF };
