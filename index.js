// Ledger: SillyTavern extension. Long-term RP memory kept outside the chat output.
// State = pure replay of the commands stored on AI messages. No build step, no deps.

const MODULE = 'ledger';
const MAX_STEPS = 5;
const ID_RE = /^[a-z0-9_]{1,24}$/;
const ROLES = ['system', 'user', 'assistant'];

const clone = (o) => JSON.parse(JSON.stringify(o));
const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oneLine = (t) => String(t ?? '').replace(/\s*\n\s*/g, ' ').trim();
const int = (v, def, min) => { v = parseInt(v, 10); return Number.isFinite(v) && v >= min ? v : def; };
const toast = (type, msg) => window.toastr?.[type]?.(msg, 'Ledger');
const validTag = (t) => /^[a-z0-9_-]{1,24}$/i.test(t || '');

// Default parser: captures the commands in group 1, strips the whole match
// (including an optional <details><summary>…</summary> wrapper around the tag).
const parserFor = (tag) => `(?:<details>\\s*<summary>[^<]*</summary>\\s*)?<${esc(tag)}>([\\s\\S]*?)(?:</${esc(tag)}>|$)(?:\\s*</details>)?`;

const DEFAULT_DEF = {
    header: [
        '<memory>',
        'After your reply, update memory inside <mem></mem>. Write only what changed; omit unchanged blocks.',
        '',
        'HOW TO WRITE A COMMAND',
        'One command per line, parts in this exact order:',
        '@COMMAND BLOCK KEY: TEXT',
        '- COMMAND: @set writes or replaces an entry. @add creates a new entry (numbered blocks: no KEY, the number is assigned for you; named blocks: same as @set). @append adds a short piece to the end of an existing entry. @del removes an entry (no TEXT).',
        '- BLOCK: the block name in [brackets] below, written exactly.',
        '- KEY: which entry. Numbered blocks: the number shown in [brackets]. Named blocks: the name (an NPC, a pair "A ↔ B", a quest title), copied exactly as shown.',
        '- TEXT: everything after the colon.',
        'Named blocks: if the KEY does not exist yet, @set, @add and @append create it, so never check first.',
        'If a block shows a note about long entries, rewrite those entries shorter with @set (same KEY).',
        '',
        'Long-term story memory. Keep entries short. Never repeat what is already stored. Remove entries that are finished or no longer true.',
    ].join('\n'),
    footer: '</memory>',
    parser: parserFor('mem'),
    prefix: '@',
    applyDepth: 0,
    injectDepth: 4,
    injectRole: 'system',
    blocks: [
        { id: 'milestones', type: 'list', description: 'Concrete turning points only (confession, betrayal, vow, death). One entry per pair: KEY = "A ↔ B", written in the same order as first used. TEXT = the arc in short beats, current state last.', maxItems: 8, keys: 'named', separator: '; ', softLimit: 400, compressPrompt: 'Entries {ids} of {block} are too long. Rewrite each shorter with @set (same KEY): merge beats, drop superseded ones, keep the current state and irreversible events.', syntax: '{prefix}set {block} <NPC> ↔ <NPC>: <arc, beats separated by ;>\n{prefix}append {block} <NPC> ↔ <NPC>: <one new beat>\n{prefix}del {block} <NPC> ↔ <NPC>' },
        { id: 'quests', type: 'list', description: 'KEY = quest title. TEXT = status, plan, reward. @del when done or failed.', maxItems: 10, keys: 'named', separator: '; ', softLimit: 300, compressPrompt: 'Entries {ids} of {block} are too long. Rewrite each shorter with @set (same KEY).', syntax: '' },
        { id: 'loot', type: 'list', description: 'Notable items the player owns. Skip trivia.', maxItems: 15, keys: 'numeric', separator: '; ', softLimit: 0, compressPrompt: '', syntax: '' },
    ],
};

// ───────────────────────────── definitions ─────────────────────────────

// v0.1 definitions had globalPrompt/tag/wrapTag. Convert them once.
function migrate(d) {
    if (typeof d.header === 'string' || !('tag' in d || 'wrapTag' in d || 'globalPrompt' in d)) return d;
    const tag = validTag(d.tag) ? d.tag : 'mem';
    const wrap = validTag(d.wrapTag) ? d.wrapTag : 'memory';
    const px = typeof d.prefix === 'string' && d.prefix.trim() ? d.prefix.trim() : '@';
    return {
        ...d,
        header: [`<${wrap}>`, `After your reply, update memory inside <${tag}></${tag}>. Write only what changed; omit unchanged blocks.`,
            `Commands start a line with ${px} . Ids refer to the numbers shown below. ${px}append adds a short piece to the end of an existing entry.`,
            String(d.globalPrompt ?? '').trim()].filter(Boolean).join('\n'),
        footer: `</${wrap}>`,
        parser: parserFor(tag),
    };
}

function normalizeDef(d) {
    d = migrate(d && typeof d === 'object' ? d : {});
    const out = {
        header: typeof d.header === 'string' ? d.header : DEFAULT_DEF.header,
        footer: typeof d.footer === 'string' ? d.footer : DEFAULT_DEF.footer,
        parser: typeof d.parser === 'string' ? d.parser : DEFAULT_DEF.parser,
        prefix: typeof d.prefix === 'string' && d.prefix.trim() ? d.prefix.trim() : '@',
        applyDepth: int(d.applyDepth, 0, 0),
        injectDepth: int(d.injectDepth, 4, 0),
        injectRole: ROLES.includes(d.injectRole) ? d.injectRole : 'system',
        blocks: [],
    };
    const seen = new Set();
    for (const b of Array.isArray(d.blocks) ? d.blocks : []) {
        const id = String(b?.id ?? '').toLowerCase();
        if (!ID_RE.test(id) || seen.has(id)) continue;
        seen.add(id);
        const blk = { id, type: b.type === 'list' ? 'list' : 'text', description: String(b.description ?? '') };
        if (blk.type === 'list') {
            blk.maxItems = int(b.maxItems, 15, 0);
            blk.keys = b.keys === 'named' ? 'named' : 'numeric';
        }
        blk.separator = typeof b.separator === 'string' ? b.separator : '; ';
        blk.softLimit = int(b.softLimit, 0, 0);
        blk.compressPrompt = String(b.compressPrompt ?? '');
        blk.syntax = String(b.syntax ?? '');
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
const presetDef = (name) => normalizeDef(settings().presets[name ?? settings().defaultPreset]);

let draft = null; // used only when no chat is open
let draftPreset = null;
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
function curPresetName() {
    const S = settings();
    const n = ctx().chatMetadata?.ledger?.preset ?? draftPreset;
    return S.presets[n] ? n : S.defaultPreset;
}
function setCurPreset(n) {
    const c = ctx();
    if (c.chatId && c.chatMetadata) (c.chatMetadata.ledger ??= { initialOps: [] }).preset = n;
    else draftPreset = n;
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

const compileParser = (src) => { try { return new RegExp(src, 'gi'); } catch { return null; } };
const groupCount = (re) => new RegExp(re.source + '|').exec('').length - 1;

function extractTags(text, parserSrc) {
    const src = String(text ?? '');
    const re = compileParser(parserSrc);
    if (!re) return { found: false, raw: '', text: src, error: true };
    const g = groupCount(re);
    const parts = [];
    let found = false;
    const stripped = src.replace(re, (...a) => {
        const whole = a[0];
        if (!whole) return whole;
        found = true;
        parts.push(String(g > 0 ? (a[1] ?? '') : whole).trim());
        return '';
    });
    return { found, raw: parts.join('\n'), text: stripped.replace(/\s+$/, '') };
}

const VERBS = ['set', 'add', 'del', 'append'];

function splitCommands(raw, px) {
    const out = [];
    let cur = null;
    for (const line of String(raw ?? '').split(/\r?\n/)) {
        const t = line.trimStart();
        if (t.startsWith(px)) {
            if (cur) out.push(cur);
            const body = t.slice(px.length);
            const i = body.indexOf(':');
            cur = i < 0 ? { head: body, text: null, line: t } : { head: body.slice(0, i), text: body.slice(i + 1), line: t };
        } else if (cur && cur.text !== null) cur.text += '\n' + line;
    }
    if (cur) out.push(cur);
    return out;
}

function finishCmd(c) {
    const m = /^\s*(\S+)\s+(\S+)\s*([\s\S]*)$/.exec(c.head);
    if (!m) return null;
    const verb = m[1].toLowerCase();
    const block = m[2].toLowerCase();
    if (!VERBS.includes(verb)) return null;
    const rest = m[3].trim();
    const ids = rest.split(/[\s,]+/).map((x) => parseInt(x, 10)).filter(Number.isInteger);
    return { verb, block, ids, key: rest.replace(/\s+/g, ' '), text: c.text == null ? null : c.text.trim() };
}

const parseCommands = (raw, def) => splitCommands(raw, def.prefix || '@').map(finishCmd).filter(Boolean);

// ───────────────────────────── state (replay) ─────────────────────────────

function emptyState(def) {
    const s = {};
    for (const b of def.blocks) {
        const sep = String(b.separator ?? '; ').replace(/\\n/g, '\n');
        s[b.id] = b.type === 'list'
            ? { type: 'list', items: [], next: 1, max: b.maxItems ?? 15, sep, named: b.keys === 'named' }
            : { type: 'text', value: '', sep };
    }
    return s;
}

const nk = (k) => String(k ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const MAX_KEY = 60;

// cmd: {verb: set|add|del|append|replace, block, ids?, key?, text?, value?}.
// Numeric list blocks address entries by ids, named ones by key (case/space-insensitive).
// Returns '' when applied, otherwise the reason it was skipped. Never throws on junk.
function applyCmd(state, c) {
    const b = state?.[c?.block];
    if (!b) return 'unknown block';
    const ids = c.ids ?? [];
    if (c.verb === 'replace') {
        if (b.type === 'text' && typeof c.value === 'string') b.value = c.value;
        else if (b.type === 'list' && Array.isArray(c.value)) {
            b.items = c.value.map((x) => ({ id: x.id, text: oneLine(x.text) }));
            for (const x of b.items) if (typeof x.id === 'number') b.next = Math.max(b.next, x.id + 1);
        } else return 'bad value';
        return '';
    }
    if (c.verb === 'del') {
        if (b.type === 'text') { b.value = ''; return ''; }
        const before = b.items.length;
        if (b.named) {
            const k = nk(c.key);
            if (!k) return 'missing key';
            b.items = b.items.filter((x) => nk(x.id) !== k);
            return b.items.length < before ? '' : `unknown key ${c.key}`;
        }
        if (!ids.length) return 'missing id';
        b.items = b.items.filter((x) => !ids.includes(x.id));
        return b.items.length < before ? '' : `unknown id ${ids.join(', ')}`;
    }
    const t = b.type === 'text' ? String(c.text ?? '').trim() : oneLine(c.text);
    if (!t) return 'missing text';
    if (b.type === 'text') {
        b.value = c.verb === 'append' && b.value ? b.value + b.sep + t : t;
        return '';
    }
    if (b.named) { // set / add / append are all upserts
        const key = String(c.key ?? '').replace(/\s+/g, ' ').trim();
        if (!key) return 'missing key';
        if (key.length > MAX_KEY) return `key too long (max ${MAX_KEY})`;
        const it = b.items.find((x) => nk(x.id) === nk(key));
        if (it) { it.text = c.verb === 'append' ? oneLine(it.text + b.sep + t) : t; return ''; }
        if (b.max > 0 && b.items.length >= b.max) return `limit reached (${b.max})`;
        b.items.push({ id: key, text: t });
        return '';
    }
    if (c.verb === 'add') {
        if (b.max > 0 && b.items.length >= b.max) return `limit reached (${b.max})`;
        b.items.push({ id: b.next++, text: t });
        return '';
    }
    if (ids[0] === undefined) return 'missing id';
    const it = b.items.find((x) => x.id === ids[0]);
    if (!it) return `unknown id ${ids[0]}`;
    it.text = c.verb === 'append' ? oneLine(it.text + b.sep + t) : t;
    return '';
}

const isAI = (m) => m && !m.is_user;

function supplierIndex(chat, applyDepth) {
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat.length - 1 - i < applyDepth) continue;
        if (isAI(chat[i])) return i;
    }
    return -1;
}

function snapshot(state) {
    const o = {};
    for (const id of Object.keys(state)) {
        const b = state[id];
        o[id] = b.type === 'list' ? b.items.map((i) => ({ id: i.id, text: i.text })) : b.value;
    }
    return o;
}

// snaps = state right after each AI message's commands (before manual ops), oldest first
function computeState(def, chat, opts = {}) {
    const applyDepth = opts.applyDepth ?? def.applyDepth;
    const initialOps = opts.initialOps ?? ctx().chatMetadata?.ledger?.initialOps ?? [];
    const state = emptyState(def);
    for (const op of initialOps) applyCmd(state, op);
    const snaps = [snapshot(state)];
    const n = chat.length;
    for (let i = 0; i < n; i++) {
        const m = chat[i];
        if (!isAI(m) || n - 1 - i < applyDepth) continue;
        if (opts.excludeLast && i === n - 1) continue;
        const L = m.extra?.ledger;
        if (!L) continue;
        if (L.raw) for (const c of parseCommands(L.raw, def)) applyCmd(state, c);
        snaps.push(snapshot(state));
        for (const op of L.ops ?? []) applyCmd(state, op);
    }
    return { state, snaps };
}

// distinct consecutive snapshots, newest first, without the one equal to the live state
function historyOf(state, snaps) {
    const live = JSON.stringify(snapshot(state));
    const out = [];
    for (const s of snaps) {
        const sg = JSON.stringify(s);
        if (out.length && out[out.length - 1].sg === sg) continue;
        out.push({ sg, s });
    }
    while (out.length && out[out.length - 1].sg === live) out.pop();
    return out.reverse().slice(0, MAX_STEPS).map((x) => x.s);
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

function compressHint(b, s) {
    if (!(b.softLimit > 0) || !b.compressPrompt.trim()) return '';
    const over = b.type === 'list'
        ? s.items.filter((i) => i.text.length > b.softLimit).map((i) => i.id)
        : (s.value.length > b.softLimit ? [''] : []);
    if (!over.length) return '';
    return b.compressPrompt
        .replace(/\{block\}/g, b.id)
        .replace(/\{ids\}/g, over.join(', '))
        .replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').trim();
}

function buildInjection(state, def) {
    if (!def.blocks.length) return '';
    const px = def.prefix;
    const L = [];
    if (def.header.trim()) L.push(def.header.replace(/\s+$/, ''));
    for (const b of def.blocks) {
        const s = state[b.id];
        const desc = b.description.trim() ? ' ' + b.description.trim() : '';
        L.push('');
        const custom = b.syntax.trim()
            ? b.syntax.split('\n').filter((l) => l.trim()).map((l) => '  ' + l.replace(/\{prefix\}/g, px).replace(/\{block\}/g, b.id))
            : null;
        if (b.type === 'list') {
            const cap = b.maxItems > 0 ? `${s.items.length}/${b.maxItems}` : `${s.items.length}`;
            L.push(`[${b.id}] (${b.keys === 'named' ? 'named list' : 'list'}, ${cap})${desc}`);
            L.push(...(custom ?? [b.keys === 'named'
                ? `  ${px}set ${b.id} <key>: <text> | ${px}append ${b.id} <key>: <text> | ${px}del ${b.id} <key>`
                : `  ${px}add ${b.id}: <text> | ${px}set ${b.id} <id>: <text> | ${px}append ${b.id} <id>: <text> | ${px}del ${b.id} <id>`]));
            if (!s.items.length) L.push('  (empty)');
            for (const it of s.items) L.push(`  [${it.id}] ${it.text}`);
        } else {
            L.push(`[${b.id}] (text)${desc}`);
            L.push(...(custom ?? [`  ${px}set ${b.id}: <text> | ${px}append ${b.id}: <text>`]));
            if (!s.value) L.push('  (empty)');
            else for (const line of s.value.split('\n')) L.push('  ' + line);
        }
        const hint = compressHint(b, s);
        if (hint) for (const line of hint.split('\n')) L.push('  ' + line);
    }
    if (def.footer.trim()) L.push(def.footer.trim());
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

// ───────────────────────────── parser debugger ─────────────────────────────

function debugParser(sample, def, state) {
    const re = compileParser(def.parser);
    if (!re) return { error: 'Invalid regex' };
    const g = groupCount(re);
    const spans = [];
    const parts = [];
    for (const m of String(sample).matchAll(re)) {
        if (!m[0]) continue;
        spans.push([m.index, m.index + m[0].length]);
        parts.push(String(g > 0 ? (m[1] ?? '') : m[0]).trim());
    }
    const st = clone(state);
    const cmds = [];
    for (const c of splitCommands(parts.join('\n'), def.prefix)) {
        const cmd = finishCmd(c);
        if (!cmd) { cmds.push({ line: c.line, ok: false, reason: 'unknown verb or missing block' }); continue; }
        const why = applyCmd(st, cmd);
        cmds.push({ line: c.line, ok: !why, reason: why });
    }
    return { spans, cmds };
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
    const t = extractTags(msg.mes, getDef().parser);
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
    const t = extractTags(msg.mes, getDef().parser);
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
    histIdx = 0;
    const c = ctx();
    if (c.chatId && c.chatMetadata) {
        const m = c.chatMetadata;
        m.ledger ??= {};
        const fresh = !m.ledger.def;
        const nd = normalizeDef(m.ledger.def ?? presetDef());
        if (fresh) m.ledger.preset = settings().defaultPreset;
        if (fresh || JSON.stringify(nd) !== JSON.stringify(m.ledger.def)) persistSoon();
        m.ledger.def = nd;
        m.ledger.initialOps ??= [];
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
function addManualOps(ops) {
    const c = ctx();
    const def = getDef();
    const i = supplierIndex(c.chat, def.applyDepth);
    if (i >= 0) {
        const msg = c.chat[i];
        const prev = msg.extra?.ledger ?? { raw: '', ops: [] };
        setLedger(msg, { raw: prev.raw ?? '', ops: [...(prev.ops ?? []), ...ops] });
        c.saveChat?.();
    } else if (c.chatMetadata) {
        c.chatMetadata.ledger ??= { initialOps: [] };
        (c.chatMetadata.ledger.initialOps ??= []).push(...ops);
        persistSoon();
    }
    refreshAll();
}
const addManualOp = (op) => addManualOps([op]);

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
let navRefs = null;
let pendingRender = false;
let histIdx = 0; // 0 = live state, n = n-th previous AI-commit state
let lastView = null;

function buildOverlay() {
    const S = settings();
    navRefs = {
        prev: h('button', { class: 'ledger-btn fa-solid fa-chevron-left', title: 'Older state', onclick: () => { histIdx++; renderOverlay(); } }),
        lab: h('span', { class: 'ledger-count', text: 'now' }),
        next: h('button', { class: 'ledger-btn fa-solid fa-chevron-right', title: 'Newer state', onclick: () => { histIdx = Math.max(0, histIdx - 1); renderOverlay(); } }),
        restore: h('button', { class: 'ledger-restore menu_button', text: 'Restore', title: 'Restore all blocks to the shown state', onclick: onRestore }),
    };
    const header = h('div', { class: 'ledger-head' },
        h('span', { class: 'ledger-title', text: 'Ledger' }),
        h('span', { class: 'ledger-badge', title: 'Commands waiting for apply depth' }),
        h('div', { class: 'ledger-nav' }, navRefs.prev, navRefs.lab, navRefs.next),
        navRefs.restore,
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

function onRestore() {
    if (!lastView || !histIdx) return;
    const snap = lastView.hist[histIdx - 1];
    if (!snap) return;
    const live = snapshot(lastView.state);
    const ops = [];
    for (const id of Object.keys(snap)) {
        if (JSON.stringify(live[id]) !== JSON.stringify(snap[id])) ops.push({ verb: 'replace', block: id, value: clone(snap[id]) });
    }
    histIdx = 0;
    if (ops.length) addManualOps(ops); else renderOverlay();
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
    const { state, snaps } = computeState(def, c.chat ?? []);
    const hist = historyOf(state, snaps);
    histIdx = Math.min(histIdx, hist.length);
    lastView = { hist, state };
    const view = histIdx === 0 ? snapshot(state) : hist[histIdx - 1];
    const editable = histIdx === 0;

    navRefs.prev.disabled = histIdx >= hist.length;
    navRefs.next.disabled = histIdx === 0;
    navRefs.lab.textContent = histIdx ? `${histIdx}/${hist.length}` : 'now';
    navRefs.restore.style.display = histIdx ? '' : 'none';

    const body = overlayEl.querySelector('.ledger-body');
    const scroll = body.scrollTop;
    body.replaceChildren();
    if (!def.blocks.length) body.append(h('div', { class: 'ledger-empty', text: 'No blocks yet. Open settings and add some.' }));
    for (const b of def.blocks) body.append(renderCard(b, state[b.id], view[b.id], editable));
    body.scrollTop = scroll;

    const badge = overlayEl.querySelector('.ledger-badge');
    const p = def.applyDepth > 0 ? pendingCount(def, c.chat ?? []) : 0;
    badge.textContent = p ? `${p} pending` : '';
    badge.style.display = p ? '' : 'none';
}

function renderCard(b, st, val, editable) {
    const head = h('div', { class: 'ledger-card-head' },
        h('span', { class: 'ledger-card-title', text: b.id, title: b.description }),
        h('span', { class: 'ledger-type', text: b.type }));
    let content;
    if (b.type === 'text') {
        const ta = h('textarea', { class: 'ledger-text text_pole', rows: 1, value: val ?? '', disabled: !editable, placeholder: '(empty)' });
        autosize(ta);
        ta.addEventListener('blur', () => {
            const v = ta.value.trim();
            if (v === st.value) return;
            addManualOp(v ? { verb: 'set', block: b.id, text: v } : { verb: 'del', block: b.id });
        });
        content = ta;
    } else {
        content = renderList(b, val ?? [], editable);
    }
    return h('div', { class: 'ledger-card' }, head, content);
}

function renderList(b, items, editable) {
    const named = b.keys === 'named';
    const ref = (it) => (named ? { key: it.id } : { ids: [it.id] });
    const wrap = h('div', { class: 'ledger-list' });
    const row = (it) => {
        const ta = h('textarea', { class: 'ledger-item text_pole', rows: 1, value: it.text, disabled: !editable });
        autosize(ta);
        ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ta.blur(); } });
        ta.addEventListener('blur', () => {
            const v = oneLine(ta.value);
            if (v === it.text) return;
            addManualOp(v ? { verb: 'set', block: b.id, ...ref(it), text: v } : { verb: 'del', block: b.id, ...ref(it) });
        });
        return h('div', { class: 'ledger-row' },
            h('span', { class: named ? 'ledger-id ledger-key' : 'ledger-id', text: String(it.id), title: String(it.id) }), ta,
            editable && h('button', { class: 'ledger-btn fa-solid fa-xmark', title: 'Delete', onclick: () => addManualOp({ verb: 'del', block: b.id, ...ref(it) }) }),
        );
    };
    for (const it of items) wrap.append(row(it));
    if (editable) {
        wrap.append(h('button', {
            class: 'ledger-add menu_button fa-solid fa-plus', title: 'Add item',
            onclick: (e) => {
                const ki = named ? h('input', { class: 'ledger-keyin text_pole', type: 'text', placeholder: 'Key' }) : null;
                const ta = h('textarea', { class: 'ledger-item text_pole', rows: 1, placeholder: 'New item' });
                const r = h('div', { class: 'ledger-row' }, h('span', { class: 'ledger-id', text: '+' }), ki, ta);
                e.currentTarget.before(r);
                let done = false;
                const commit = () => {
                    if (done) return;
                    done = true;
                    const v = oneLine(ta.value);
                    const k = ki ? oneLine(ki.value) : '';
                    if (v && (!named || k)) addManualOp({ verb: 'add', block: b.id, text: v, ...(named ? { key: k } : {}) }); else r.remove();
                };
                r.addEventListener('focusout', (ev) => { if (!r.contains(ev.relatedTarget)) commit(); });
                ta.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ta.blur(); } });
                ki?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); ta.focus(); } });
                (ki ?? ta).focus();
            },
        }));
    }
    return wrap;
}

// ───────────────────────────── settings window ─────────────────────────────

let modalEl = null;
let lastSample = '';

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

    const parserInput = h('input', { class: 'text_pole ledger-mono', type: 'text', value: def.parser });
    const parserErr = h('div', { class: 'ledger-err', text: 'Invalid regex: the parser will find nothing.' });
    const checkParser = () => { parserErr.style.display = compileParser(parserInput.value) ? 'none' : ''; };
    parserInput.addEventListener('input', () => { def.parser = parserInput.value; checkParser(); touch(); });
    checkParser();

    const general = h('div', { class: 'ledger-section' },
        h('h4', { text: 'General' }),
        h('label', { class: 'checkbox_label' }, h('input', { type: 'checkbox', checked: S.enabled, onchange: (e) => { S.enabled = e.target.checked; saveSettings(); touch(); } }), h('span', { text: 'Enabled' })),
        h('div', { class: 'ledger-grid' },
            num('Apply depth', 'applyDepth', 0),
            num('Inject depth', 'injectDepth', 0),
            h('label', { class: 'ledger-field' }, 'Inject role',
                h('select', { class: 'text_pole', onchange: (e) => { def.injectRole = e.target.value; touch(); } }, ROLES.map((r) => h('option', { value: r, text: r, selected: r === def.injectRole })))),
            h('label', { class: 'ledger-field' }, 'Command prefix',
                h('input', { class: 'text_pole', type: 'text', value: def.prefix, onchange: (e) => { const v = e.target.value.trim(); if (v) def.prefix = v; e.target.value = def.prefix; touch(); } })),
        ),
        h('label', { class: 'ledger-field' }, 'Parser regex (flags: gi). Group 1 = commands; the whole match is stripped from the message. No group = whole match.', parserInput),
        parserErr,
    );

    const hf = h('div', { class: 'ledger-section' }, h('h4', { text: 'Header (before blocks)' }),
        h('textarea', { class: 'text_pole', rows: 6, value: def.header, oninput: (e) => { def.header = e.target.value; touch(); } }),
        h('h4', { text: 'Footer (after blocks)' }),
        h('textarea', { class: 'text_pole', rows: 2, value: def.footer, oninput: (e) => { def.footer = e.target.value; touch(); } }));

    const blocks = h('div', { class: 'ledger-section' }, h('h4', { text: 'Blocks' }));
    def.blocks.forEach((b, i) => {
        const move = (d) => { const j = i + d; if (j < 0 || j >= def.blocks.length) return; [def.blocks[i], def.blocks[j]] = [def.blocks[j], def.blocks[i]]; touch(); rerender(); };
        blocks.append(h('div', { class: 'ledger-bcard' },
            h('div', { class: 'ledger-bhead' },
                h('b', { text: b.id }),
                h('select', { class: 'text_pole', onchange: (e) => { b.type = e.target.value; if (b.type === 'list') { b.maxItems ??= 15; b.keys ??= 'numeric'; } else { delete b.maxItems; delete b.keys; } touch(); rerender(); } },
                    ['text', 'list'].map((t) => h('option', { value: t, text: t, selected: t === b.type }))),
                b.type === 'list' && h('select', { class: 'text_pole', title: 'How entries are addressed', onchange: (e) => { b.keys = e.target.value; touch(); rerender(); } },
                    [['numeric', 'numbered'], ['named', 'named']].map(([v, l]) => h('option', { value: v, text: l, selected: v === b.keys }))),
                b.type === 'list' && h('label', { class: 'ledger-inline' }, 'max',
                    h('input', { class: 'text_pole ledger-max', type: 'number', min: 0, value: b.maxItems, title: '0 = unlimited', onchange: (e) => { b.maxItems = int(e.target.value, 15, 0); touch(); } })),
                h('span', { class: 'ledger-spacer' }),
                h('button', { class: 'ledger-btn fa-solid fa-arrow-up', title: 'Move up', onclick: () => move(-1) }),
                h('button', { class: 'ledger-btn fa-solid fa-arrow-down', title: 'Move down', onclick: () => move(1) }),
                h('button', { class: 'ledger-btn fa-solid fa-trash', title: 'Delete', onclick: async () => { if (await askConfirm(`Delete block "${b.id}"? Its data is hidden, not erased.`)) { def.blocks.splice(i, 1); touch(); rerender(); } } }),
            ),
            h('textarea', { class: 'text_pole', rows: 2, placeholder: 'Description for the model: what belongs here, update rules', value: b.description, oninput: (e) => { b.description = e.target.value; touch(); } }),
            h('textarea', { class: 'text_pole ledger-mono', rows: 2, value: b.syntax, placeholder: 'Syntax example for the model. Empty = auto-generated line. {prefix} and {block} are substituted.', oninput: (e) => { b.syntax = e.target.value; touch(); } }),
            h('div', { class: 'ledger-bhead' },
                h('label', { class: 'ledger-inline' }, '@append separator',
                    h('input', { class: 'text_pole ledger-sep', type: 'text', value: b.separator, title: 'Use \\n for a newline', onchange: (e) => { b.separator = e.target.value; touch(); } })),
                h('label', { class: 'ledger-inline' }, 'soft limit (chars, 0 = off)',
                    h('input', { class: 'text_pole ledger-max', type: 'number', min: 0, value: b.softLimit, onchange: (e) => { b.softLimit = int(e.target.value, 0, 0); touch(); } })),
            ),
            h('textarea', { class: 'text_pole', rows: 2, value: b.compressPrompt, placeholder: 'Shown only when an entry exceeds the soft limit. {block} = block id, {ids} = ids of the long entries.', oninput: (e) => { b.compressPrompt = e.target.value; touch(); } }),
        ));
    });
    blocks.append(h('button', {
        class: 'menu_button', text: 'Add block',
        onclick: async () => {
            const id = (await askName('Block id (a-z, 0-9, _; max 24; cannot be renamed later)'))?.toLowerCase();
            if (!id) return;
            if (!ID_RE.test(id)) return toast('error', 'Bad id. Use a-z, 0-9 and _ (1 to 24 chars).');
            if (def.blocks.some((x) => x.id === id)) return toast('error', 'That id already exists.');
            def.blocks.push({ id, type: 'list', description: '', maxItems: 15, keys: 'numeric', separator: '; ', softLimit: 0, compressPrompt: '', syntax: '' });
            touch(); rerender();
        },
    }));

    box.replaceChildren(
        h('div', { class: 'ledger-mhead' }, h('h3', { text: 'Ledger settings' }), h('button', { class: 'ledger-btn fa-solid fa-xmark', onclick: closeSettings })),
        presetBar(S, rerender), general, hf, blocks,
        h('div', { class: 'ledger-section' }, h('button', { class: 'menu_button', text: 'Preview prompt / test parser', onclick: showPreview })),
    );
    box.scrollTop = scroll;
}

function applyPreset(name) {
    replaceDef(normalizeDef(settings().presets[name]));
    setCurPreset(name);
    renderSettings();
    scheduleRefresh();
}

function presetBar(S, rerender) {
    const cur = curPresetName();
    const names = Object.keys(S.presets);
    const sel = h('select', { class: 'text_pole', title: 'Selecting a preset replaces this chat\'s definition', onchange: () => applyPreset(sel.value) },
        names.map((n) => h('option', { value: n, selected: n === cur, text: n + (n === S.defaultPreset ? ' ★' : '') })));
    const btn = (text, fn, title) => h('button', { class: 'menu_button', text, title, onclick: fn });
    const file = h('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
    file.addEventListener('change', async () => {
        try {
            const j = JSON.parse(await file.files[0].text());
            const d = normalizeDef(j.definition ?? j);
            let name = String(j.name || file.files[0].name.replace(/\.json$/i, '')).trim() || 'Imported';
            while (S.presets[name]) name += ' (2)';
            S.presets[name] = d; saveSettings(); applyPreset(name); toast('success', `Imported "${name}"`);
        } catch { toast('error', 'Import failed: not a valid preset JSON.'); }
        file.value = '';
    });
    return h('div', { class: 'ledger-section' }, h('h4', { text: 'Preset' }), sel,
        h('div', { class: 'ledger-btnrow' },
            btn('Save', () => { S.presets[cur] = normalizeDef(getDef()); saveSettings(); toast('success', `Saved "${cur}"`); }, 'Overwrite the selected preset with this chat\'s definition'),
            btn('Save as new', async () => {
                const name = await askName('Preset name');
                if (!name) return;
                if (S.presets[name] && !(await askConfirm(`Overwrite "${name}"?`))) return;
                S.presets[name] = normalizeDef(getDef()); setCurPreset(name); saveSettings(); rerender();
            }),
            btn('Delete', async () => {
                if (names.length <= 1) return toast('error', 'Keep at least one preset.');
                if (!(await askConfirm(`Delete preset "${cur}"? This chat switches to the default preset.`))) return;
                delete S.presets[cur];
                if (S.defaultPreset === cur) S.defaultPreset = Object.keys(S.presets)[0];
                saveSettings(); applyPreset(S.defaultPreset);
            }),
            btn('Set as default', () => { S.defaultPreset = cur; saveSettings(); rerender(); }, 'Used for new chats'),
            btn('Import JSON', () => file.click()),
            btn('Export JSON', () => {
                const out = JSON.stringify({ ledger_preset: 2, name: cur, definition: normalizeDef(S.presets[cur]) }, null, 2);
                const a = h('a', { href: URL.createObjectURL(new Blob([out], { type: 'application/json' })), download: `${cur}.json` });
                a.click(); URL.revokeObjectURL(a.href);
            }),
            file,
        ));
}

function renderDebug(sample, def, state) {
    if (!sample.trim()) return [h('div', { class: 'ledger-hint', text: 'Paste a model reply above to see what the parser captures.' })];
    const r = debugParser(sample, def, state);
    if (r.error) return [h('div', { class: 'ledger-err', text: r.error })];
    const marked = [];
    let pos = 0;
    for (const [a, b] of r.spans) {
        if (a < pos) continue;
        marked.push(sample.slice(pos, a), h('mark', { text: sample.slice(a, b) }));
        pos = b;
    }
    marked.push(sample.slice(pos));
    const out = [h('pre', { class: 'ledger-pre' }, marked)];
    if (!r.spans.length) out.push(h('div', { class: 'ledger-err', text: 'Parser matched nothing.' }));
    else if (!r.cmds.length) out.push(h('div', { class: 'ledger-err', text: 'Matched, but no command lines found (check the prefix).' }));
    for (const c of r.cmds) {
        out.push(h('div', { class: c.ok ? 'ledger-ok' : 'ledger-err', text: `${c.ok ? '✓' : '✗'} ${c.line.slice(0, 120)}${c.ok ? '' : '  → ' + c.reason}` }));
    }
    return out;
}

function showPreview() {
    const def = getDef();
    const { state } = computeState(def, ctx().chat ?? []);
    const text = buildInjection(state, def) || '(nothing: no blocks defined)';
    const out = h('div', { class: 'ledger-dbg' });
    const sample = h('textarea', { class: 'text_pole', rows: 6, placeholder: 'Paste a model reply here…', value: lastSample });
    const draw = () => out.replaceChildren(...renderDebug(sample.value, def, state));
    sample.addEventListener('input', () => { lastSample = sample.value; draw(); });
    draw();
    const bd = h('div', { class: 'ledger-backdrop ledger-top', onmousedown: (e) => { if (e.target === bd) bd.remove(); } },
        h('div', { class: 'ledger-modal' },
            h('div', { class: 'ledger-mhead' }, h('h3', { text: 'Injected prompt' }), h('button', { class: 'ledger-btn fa-solid fa-xmark', onclick: () => bd.remove() })),
            h('pre', { class: 'ledger-pre', text }),
            h('div', { class: 'ledger-mhead' }, h('h3', { text: 'Parser test' })),
            sample, out));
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

export const __test = { normalizeDef, extractTags, parseCommands, computeState, historyOf, buildInjection, applyCmd, supplierIndex, debugParser, DEFAULT_DEF };
