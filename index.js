/**
 * Speaker Sprites - SillyTavern UI extension.
 *
 * Watches a character reply (while it streams, and after it is received / edited / swiped) for speaker
 * labels at the start of a line ("Name:", "**Name:**", "**Name**:", "[Name]:"). The LAST label that matches
 * a configured speaker is the active speaker, and the displayed character image is switched to that
 * speaker's image:
 *   - expression mode: runs the Character Expressions slash commands /costume and /expression-set
 *   - overlay mode:    shows a custom <img> positioned over the expression sprite
 *
 * Only the public extension API is used (SillyTavern.getContext()), as recommended by the official docs:
 * https://docs.sillytavern.app/for-contributors/writing-extensions/
 */

const MODULE_NAME = 'speaker_sprites';
const LOG = '[Speaker Sprites]';
const OVERLAY_ID = 'speaker_sprites_overlay';

/** Wait after /costume before /expression-set (the expressions extension reloads the sprite list asynchronously). */
const COSTUME_SETTLE_MS = 350;
/** After switching sprite folder, set the expression once more in case the expressions classifier ran late. */
const EXPRESSION_REAPPLY_MS = 1200;
/** How often the overlay re-reads the position of #expression-holder (it can be dragged / resized). */
const LAYOUT_POLL_MS = 400;
/** Wait after a chat is loaded before restoring the last speaker (lets the expressions extension finish loading). */
const CHAT_RESTORE_DELAY_MS = 600;

export const defaultSettings = Object.freeze({
    enabled: true,
    /** @type {'expression'|'overlay'} */
    mode: 'expression',
    caseInsensitive: true,
    throttleMs: 150,
    hideOriginal: true,
    defaultFolder: '',
    defaultExpression: '',
    defaultImage: '',
    /** @type {{id: string, name: string, folder: string, expression: string, image: string}[]} */
    mappings: [],
});

/* -------------------------------------------------------------------------------------------------- */
/* Pure helpers (no DOM / no SillyTavern access, exported so they can be unit tested)                 */
/* -------------------------------------------------------------------------------------------------- */

export function escapeRegex(text) {
    // Only characters that may be escaped under the "u" flag.
    return String(text).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** "Alice, Ali" -> ["Alice", "Ali"] */
export function splitNames(field) {
    return String(field ?? '')
        .split(/[,\n]/)
        .map(x => x.trim().replace(/\s+/g, ' '))
        .filter(Boolean);
}

function normalizeName(name, caseInsensitive) {
    const collapsed = String(name).trim().replace(/\s+/g, ' ');
    return caseInsensitive ? collapsed.toLowerCase() : collapsed;
}

export function makeId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/**
 * Builds a regex that matches a known speaker label at the start of a line.
 *
 * Accepted shapes (all optional decoration is ignored):
 *   Name:        **Name:**     **Name**:     *Name*:     __Name__:     [Name]:     [Name:]     (Name):
 *   - Name:      > Name:       <b>Name:</b>  Name :      NAME:  (when case-insensitive)
 *
 * @param {{id: string, name: string}[]} mappings
 * @param {{caseInsensitive?: boolean, substitute?: (s: string) => string}} [options]
 * @returns {{regex: RegExp, lookup: Map<string, string>, caseInsensitive: boolean} | null}
 */
export function buildMatcher(mappings, { caseInsensitive = true, substitute = x => x } = {}) {
    /** @type {Map<string, string>} normalized name -> mapping id */
    const lookup = new Map();
    /** @type {Map<string, string>} normalized name -> display name (for the regex) */
    const display = new Map();

    for (const row of mappings ?? []) {
        for (const raw of splitNames(row?.name)) {
            let name = raw;
            try {
                name = String(substitute(raw) ?? raw);
            } catch {
                // keep the raw text
            }
            name = name.trim().replace(/\s+/g, ' ');
            if (!name) continue;
            const key = normalizeName(name, caseInsensitive);
            if (!lookup.has(key)) {
                lookup.set(key, row.id);
                display.set(key, name);
            }
        }
    }

    if (lookup.size === 0) return null;

    const alternatives = [...display.values()]
        .sort((a, b) => b.length - a.length)
        .map(name => escapeRegex(name).replace(/ /g, '[ \\t]+'));

    const emphasis = '(?:\\*{1,3}|_{1,3}|~{1,2})';
    const source = [
        '^[ \\t]*',
        '(?:[-+>][ \\t]+)*', // list bullets / quote markers
        '(?:<\\/?(?:b|i|u|strong|em)>[ \\t]*)*', // simple HTML emphasis tags
        `(?:${emphasis}|\\[|\\()?[ \\t]*`, // opening **, *, __, [ or (
        `(${alternatives.join('|')})`, // the speaker name
        `[ \\t]*(?:${emphasis}|\\]|\\))?`, // closing **, ], ) before the colon: **Name**: [Name]:
        '[ \\t]*[:\\uFF1A]', // ASCII or full-width colon
    ].join('');

    const regex = new RegExp(source, caseInsensitive ? 'gimu' : 'gmu');
    return { regex, lookup, caseInsensitive };
}

/**
 * Returns the LAST speaker label in the text that belongs to a configured speaker.
 * @returns {{id: string, name: string, index: number} | null}
 */
export function findLastSpeaker(text, matcher) {
    if (!matcher || !text) return null;
    let found = null;
    for (const match of String(text).matchAll(matcher.regex)) {
        const id = matcher.lookup.get(normalizeName(match[1], matcher.caseInsensitive));
        if (id) {
            found = { id, name: match[1], index: match.index ?? 0 };
        }
    }
    return found;
}

/** Makes a value safe to put in the argument of a slash command (no pipes, newlines, or macro braces). */
export function cleanSlashArg(value) {
    return String(value ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[|{}]/g, '')
        .trim();
}

/* -------------------------------------------------------------------------------------------------- */
/* Runtime state                                                                                      */
/* -------------------------------------------------------------------------------------------------- */

const state = {
    /** id of the mapping row of the current speaker, or null when none has been seen in this chat */
    activeId: null,
    defaultApplied: false,
    lastFolder: null,
    lastExpression: null,
    lastOverlayUrl: null,
    matcherSignature: '',
    matcher: null,
    streamText: '',
    streamTimer: null,
    reapplyTimer: null,
    restoreTimer: null,
    applying: false,
    pending: null,
    overlayToken: 0,
    layoutTimer: null,
    lastWarnAt: 0,
    initialized: false,
};

function getContext() {
    return SillyTavern.getContext();
}

function getSettings() {
    const { extensionSettings } = getContext();
    return extensionSettings[MODULE_NAME];
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function warnOnce(message, error) {
    console.warn(LOG, message, error ?? '');
    const now = Date.now();
    if (now - state.lastWarnAt > 10000 && typeof toastr !== 'undefined') {
        state.lastWarnAt = now;
        toastr.warning(message, 'Speaker Sprites');
    }
}

/** Fills missing settings with defaults and makes sure every mapping row has an id. */
function loadSettings() {
    const { extensionSettings } = getContext();
    const existing = extensionSettings[MODULE_NAME] ?? {};
    const merged = { ...structuredClone(defaultSettings), ...existing };

    if (merged.mode !== 'expression' && merged.mode !== 'overlay') merged.mode = 'expression';
    if (!Array.isArray(merged.mappings)) merged.mappings = [];
    merged.mappings = merged.mappings
        .filter(row => row && typeof row === 'object')
        .map(row => ({
            id: typeof row.id === 'string' && row.id ? row.id : makeId(),
            name: String(row.name ?? ''),
            folder: String(row.folder ?? ''),
            expression: String(row.expression ?? ''),
            image: String(row.image ?? ''),
        }));

    extensionSettings[MODULE_NAME] = merged;
    return merged;
}

function saveSettings() {
    getContext().saveSettingsDebounced();
}

function getMatcher() {
    const ctx = getContext();
    const s = getSettings();
    // Macros such as the character name can change between chats, so include it in the cache key.
    const signature = JSON.stringify([s.caseInsensitive, ctx.name2, ctx.name1, s.mappings.map(m => [m.id, m.name])]);
    if (signature !== state.matcherSignature) {
        state.matcher = buildMatcher(s.mappings, {
            caseInsensitive: s.caseInsensitive,
            substitute: text => ctx.substituteParams(text),
        });
        state.matcherSignature = signature;
    }
    return state.matcher;
}

function invalidateMatcher() {
    state.matcherSignature = '';
}

function resetApplied() {
    state.lastFolder = null;
    state.lastExpression = null;
    state.lastOverlayUrl = null;
    clearTimeout(state.reapplyTimer);
    state.reapplyTimer = null;
}

function resetChatState() {
    state.activeId = null;
    state.defaultApplied = false;
    state.streamText = '';
    clearTimeout(state.streamTimer);
    state.streamTimer = null;
    resetApplied();
}

/* -------------------------------------------------------------------------------------------------- */
/* Detecting and applying                                                                             */
/* -------------------------------------------------------------------------------------------------- */

/**
 * Looks for the active speaker in `text` and applies its image.
 * @param {string} text Message text (so far, when streaming)
 * @param {{force?: boolean}} [options] force: re-apply even if the speaker did not change
 */
function evaluateText(text, { force = false } = {}) {
    const s = getSettings();
    if (!s.enabled) return;

    const hit = findLastSpeaker(text, getMatcher());

    if (hit) {
        const changed = hit.id !== state.activeId;
        state.activeId = hit.id;
        if (changed || force) {
            const row = s.mappings.find(m => m.id === hit.id);
            if (row) requestApply({ folder: row.folder, expression: row.expression, image: row.image }, { force });
        }
        return;
    }

    // No speaker label found: keep whatever is shown. Only if nothing was ever shown in this chat, use the default.
    if (state.activeId === null && !state.defaultApplied) {
        const target = { folder: s.defaultFolder, expression: s.defaultExpression, image: s.defaultImage };
        if (target.folder || target.expression || target.image) {
            state.defaultApplied = true;
            requestApply(target, { force: false });
        }
    }
}

/** Serialises applications so slow slash commands never overlap; only the newest pending request runs next. */
async function requestApply(target, { force }) {
    state.pending = { target, force };
    if (state.applying) return;
    state.applying = true;
    try {
        while (state.pending) {
            const job = state.pending;
            state.pending = null;
            try {
                await runApply(job.target, job.force);
            } catch (error) {
                warnOnce('Could not switch the speaker image.', error);
            }
        }
    } finally {
        state.applying = false;
    }
}

async function runApply(target, force) {
    const s = getSettings();
    if (!s.enabled) return;
    if (s.mode === 'overlay') {
        showOverlayImage(String(target.image ?? '').trim(), force);
    } else {
        await applyExpression(target, force);
    }
}

async function runSlash(command) {
    const { executeSlashCommandsWithOptions } = getContext();
    const result = await executeSlashCommandsWithOptions(command);
    if (result?.isError) {
        throw new Error(result.errorMessage || `Command failed: ${command}`);
    }
    return result;
}

async function applyExpression(target, force) {
    // Expression mode drives the Character Expressions extension, so hide any overlay left over from overlay mode.
    hideOverlay();

    // A late re-apply for the previous speaker must never land on the new speaker's sprite folder.
    clearTimeout(state.reapplyTimer);
    state.reapplyTimer = null;

    const folder = cleanSlashArg(target.folder);
    const expression = cleanSlashArg(target.expression);
    let folderChanged = false;

    // An empty folder means "leave the current sprite folder alone".
    if (folder && folder !== state.lastFolder) {
        await runSlash(`/costume ${folder}`);
        state.lastFolder = folder;
        folderChanged = true;
        await sleep(COSTUME_SETTLE_MS);
    }

    if (!expression) return;
    if (!(force || folderChanged || expression !== state.lastExpression)) return;

    await runSlash(buildExpressionCommand(expression));
    state.lastExpression = expression;

    if (folderChanged) {
        clearTimeout(state.reapplyTimer);
        state.reapplyTimer = setTimeout(() => {
            state.reapplyTimer = null;
            if (!getSettings().enabled || getSettings().mode !== 'expression') return;
            runSlash(buildExpressionCommand(expression)).catch(error => console.debug(LOG, 'Re-apply failed', error));
        }, EXPRESSION_REAPPLY_MS);
    }
}

function buildExpressionCommand(expression) {
    // "sprite:joy-2" picks one exact sprite file; anything else is an expression label.
    if (/^sprite:/i.test(expression)) {
        return `/expression-set type=sprite ${expression.replace(/^sprite:/i, '').trim()}`;
    }
    return `/expression-set ${expression}`;
}

/* -------------------------------------------------------------------------------------------------- */
/* Overlay mode                                                                                       */
/* -------------------------------------------------------------------------------------------------- */

function getOverlay(create = false) {
    let element = document.getElementById(OVERLAY_ID);
    if (!element && create) {
        element = document.createElement('img');
        element.id = OVERLAY_ID;
        element.alt = '';
        element.draggable = false;
        document.body.appendChild(element);
    }
    return element;
}

function isDisplayed(element) {
    return !!element && getComputedStyle(element).display !== 'none';
}

/** Places the overlay over #expression-holder, or centred when Visual Novel mode is showing. */
function positionOverlay() {
    const overlay = getOverlay();
    if (!overlay) return;

    const vnWrapper = document.getElementById('visual-novel-wrapper');
    const holder = document.getElementById('expression-holder');
    const reset = () => {
        overlay.style.left = overlay.style.top = overlay.style.width = overlay.style.height = '';
        overlay.style.bottom = '';
    };

    overlay.classList.remove('ss-layout-vn', 'ss-layout-holder');

    if (isDisplayed(vnWrapper)) {
        reset();
        overlay.classList.add('ss-layout-vn');
        return;
    }

    if (isDisplayed(holder)) {
        const rect = holder.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            overlay.classList.add('ss-layout-holder');
            overlay.style.left = `${rect.left}px`;
            overlay.style.top = `${rect.top}px`;
            overlay.style.width = `${rect.width}px`;
            overlay.style.height = `${rect.height}px`;
            overlay.style.bottom = 'auto';
            return;
        }
    }

    // No expression sprite is displayed (character has no sprites): use the default sprite area.
    reset();
}

function startLayoutPolling() {
    if (state.layoutTimer) return;
    state.layoutTimer = setInterval(positionOverlay, LAYOUT_POLL_MS);
}

function stopLayoutPolling() {
    clearInterval(state.layoutTimer);
    state.layoutTimer = null;
}

function setOverlayBodyClasses(active) {
    const s = getSettings();
    document.body.classList.toggle('speaker-sprites-overlay-on', active);
    document.body.classList.toggle('speaker-sprites-hide-original', active && !!s.hideOriginal);
}

function showOverlayImage(url, force = false) {
    if (!url) {
        hideOverlay();
        return;
    }

    const overlay = getOverlay(true);
    positionOverlay();
    startLayoutPolling();

    if (!force && state.lastOverlayUrl === url && overlay.classList.contains('ss-visible')) return;

    const token = ++state.overlayToken;
    const probe = new Image();
    probe.onload = () => {
        if (token !== state.overlayToken) return; // a newer image was requested
        overlay.src = url;
        overlay.classList.add('ss-visible');
        state.lastOverlayUrl = url;
        setOverlayBodyClasses(true);
        positionOverlay();
    };
    probe.onerror = () => {
        if (token !== state.overlayToken) return;
        warnOnce(`Could not load overlay image: ${url}`);
    };
    probe.src = url;
}

function hideOverlay() {
    state.overlayToken++;
    state.lastOverlayUrl = null;
    stopLayoutPolling();
    const overlay = getOverlay();
    if (overlay) {
        overlay.classList.remove('ss-visible');
    }
    setOverlayBodyClasses(false);
}

/* -------------------------------------------------------------------------------------------------- */
/* Event handlers                                                                                     */
/* -------------------------------------------------------------------------------------------------- */

/** STREAM_TOKEN_RECEIVED passes the text generated so far (cumulative), see StreamingProcessor.generate(). */
function onStreamToken(text) {
    const s = getSettings();
    if (!s?.enabled) return;

    const { streamingProcessor } = getContext();
    if (streamingProcessor?.type === 'impersonate') return;

    const prefix = streamingProcessor?.type === 'continue' ? String(streamingProcessor.continueMessage ?? '') : '';
    state.streamText = prefix + String(text ?? '');

    if (state.streamTimer) return; // throttled: the timer will read the latest text
    state.streamTimer = setTimeout(() => {
        state.streamTimer = null;
        evaluateText(state.streamText);
    }, Math.max(50, Number(s.throttleMs) || defaultSettings.throttleMs));
}

function evaluateMessage(messageId, { force = false } = {}) {
    const s = getSettings();
    if (!s?.enabled) return;

    clearTimeout(state.streamTimer);
    state.streamTimer = null;

    const { chat } = getContext();
    const id = Number(messageId);
    const message = Array.isArray(chat) ? chat[id] : null;
    if (!message || message.is_user || message.is_system) return;
    if (id !== chat.length - 1) return; // only the newest message drives the display

    evaluateText(String(message.mes ?? ''), { force });
}

function evaluateLastCharacterMessage({ force = false } = {}) {
    const { chat } = getContext();
    if (!Array.isArray(chat)) return;
    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (message && !message.is_user && !message.is_system) {
            evaluateText(String(message.mes ?? ''), { force });
            return;
        }
    }
}

function onChatChanged() {
    resetChatState();
    hideOverlay();
    clearTimeout(state.restoreTimer);
    state.restoreTimer = setTimeout(() => {
        state.restoreTimer = null;
        evaluateLastCharacterMessage();
    }, CHAT_RESTORE_DELAY_MS);
}

function registerEvents() {
    const ctx = getContext();
    const { eventSource } = ctx;
    const types = ctx.eventTypes ?? ctx.event_types;

    const on = (type, handler) => {
        if (type) {
            eventSource.on(type, handler);
        } else {
            console.warn(LOG, 'Event type missing in this SillyTavern version, skipped.');
        }
    };

    on(types.STREAM_TOKEN_RECEIVED, onStreamToken);
    on(types.MESSAGE_RECEIVED, messageId => evaluateMessage(messageId));
    on(types.CHARACTER_MESSAGE_RENDERED, messageId => evaluateMessage(messageId, { force: true }));
    on(types.MESSAGE_UPDATED, messageId => evaluateMessage(messageId));
    on(types.MESSAGE_EDITED, messageId => evaluateMessage(messageId));
    on(types.MESSAGE_SWIPED, messageId => evaluateMessage(messageId));
    on(types.CHAT_CHANGED, onChatChanged);
    window.addEventListener('resize', () => {
        if (getOverlay()) positionOverlay();
    });
}

/* -------------------------------------------------------------------------------------------------- */
/* Settings UI                                                                                        */
/* -------------------------------------------------------------------------------------------------- */

/** "third-party/<folder>" (or just "<folder>" for built-in), derived from where this file was loaded from. */
function getExtensionName() {
    const match = new URL(import.meta.url).pathname.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
    return match ? decodeURIComponent(match[1]) : 'third-party/speaker-sprites';
}

const MODE_HINTS = {
    expression: 'Runs /costume <folder> and /expression-set <expression> through SillyTavern. Note: /costume saves a sprite folder override for the current character (see "Clear costume override").',
    overlay: 'Shows the image URL of the active speaker as an overlay at the position of the expression sprite (or centred in Visual Novel mode). Nothing is changed in the Character Expressions settings.',
};

function createRowElement(row) {
    const $row = $('<div class="ss-row"></div>').attr('data-id', row.id);
    const fields = [
        ['name', 'Alice, Ali'],
        ['folder', 'Alice or Alice/angry'],
        ['expression', 'joy'],
        ['image', 'https://... or /path/image.png'],
    ];
    for (const [field, placeholder] of fields) {
        $('<input type="text" class="text_pole ss-field">')
            .attr('data-field', field)
            .attr('placeholder', placeholder)
            .val(row[field] ?? '')
            .appendTo($row);
    }
    $('<div class="menu_button menu_button_icon ss-remove fa-solid fa-trash-can" title="Remove this speaker"></div>').appendTo($row);
    return $row;
}

function renderRows() {
    const $rows = $('#speaker_sprites_rows').empty();
    for (const row of getSettings().mappings) {
        $rows.append(createRowElement(row));
    }
}

function updateModeUi() {
    const s = getSettings();
    $('#speaker_sprites_mode_hint').text(MODE_HINTS[s.mode] ?? '');
    $('.ss-overlay-only').toggle(s.mode === 'overlay');
}

function updateTestResult() {
    const text = String($('#speaker_sprites_test_input').val() ?? '');
    const hit = findLastSpeaker(text, getMatcher());
    $('#speaker_sprites_test_result').text(hit ? hit.name : text.trim() ? '(none - image would not change)' : '-');
}

/** Called after any setting that changes what should be shown. */
function onBehaviourChanged({ reapply = true } = {}) {
    const s = getSettings();
    invalidateMatcher();
    resetApplied();
    if (!s.enabled) {
        hideOverlay();
        return;
    }
    if (s.mode !== 'overlay') hideOverlay();
    if (reapply) evaluateLastCharacterMessage({ force: true });
}

async function initSettingsUi() {
    const ctx = getContext();
    const extensionName = getExtensionName();

    let html;
    if (typeof ctx.renderExtensionTemplateAsync === 'function') {
        html = await ctx.renderExtensionTemplateAsync(extensionName, 'settings');
    } else {
        html = await $.get(`/scripts/extensions/${extensionName}/settings.html`);
    }
    $('#extensions_settings2').append(html);

    const s = getSettings();

    $('#speaker_sprites_enabled').prop('checked', s.enabled).on('input', function () {
        s.enabled = !!$(this).prop('checked');
        saveSettings();
        onBehaviourChanged();
    });

    $('#speaker_sprites_case_insensitive').prop('checked', s.caseInsensitive).on('input', function () {
        s.caseInsensitive = !!$(this).prop('checked');
        saveSettings();
        onBehaviourChanged();
        updateTestResult();
    });

    $('#speaker_sprites_mode').val(s.mode).on('change', function () {
        s.mode = $(this).val() === 'overlay' ? 'overlay' : 'expression';
        saveSettings();
        updateModeUi();
        onBehaviourChanged();
    });

    $('#speaker_sprites_hide_original').prop('checked', s.hideOriginal).on('input', function () {
        s.hideOriginal = !!$(this).prop('checked');
        saveSettings();
        if (state.lastOverlayUrl) setOverlayBodyClasses(true);
    });

    $('#speaker_sprites_throttle').val(s.throttleMs).on('input', function () {
        const value = Number($(this).val());
        s.throttleMs = Number.isFinite(value) ? Math.min(2000, Math.max(50, value)) : defaultSettings.throttleMs;
        saveSettings();
    });

    for (const [id, key] of [
        ['speaker_sprites_default_folder', 'defaultFolder'],
        ['speaker_sprites_default_expression', 'defaultExpression'],
        ['speaker_sprites_default_image', 'defaultImage'],
    ]) {
        $(`#${id}`).val(s[key]).on('input', function () {
            s[key] = String($(this).val() ?? '');
            saveSettings();
        });
    }

    renderRows();

    $('#speaker_sprites_add').on('click', () => {
        const row = { id: makeId(), name: '', folder: '', expression: '', image: '' };
        s.mappings.push(row);
        $('#speaker_sprites_rows').append(createRowElement(row));
        saveSettings();
    });

    $('#speaker_sprites_rows')
        .on('input', '.ss-field', function () {
            const id = $(this).closest('.ss-row').attr('data-id');
            const row = s.mappings.find(m => m.id === id);
            if (!row) return;
            row[$(this).attr('data-field')] = String($(this).val() ?? '');
            saveSettings();
            if ($(this).attr('data-field') === 'name') {
                invalidateMatcher();
                updateTestResult();
            }
        })
        .on('click', '.ss-remove', function () {
            const id = $(this).closest('.ss-row').attr('data-id');
            const index = s.mappings.findIndex(m => m.id === id);
            if (index === -1) return;
            s.mappings.splice(index, 1);
            if (state.activeId === id) state.activeId = null;
            $(this).closest('.ss-row').remove();
            saveSettings();
            invalidateMatcher();
            updateTestResult();
        });

    $('#speaker_sprites_test_input').on('input', updateTestResult);

    $('#speaker_sprites_redetect').on('click', () => {
        resetApplied();
        evaluateLastCharacterMessage({ force: true });
    });

    $('#speaker_sprites_clear_costume').on('click', async () => {
        try {
            await runSlash('/costume');
            state.lastFolder = null;
            if (typeof toastr !== 'undefined') toastr.info('Sprite folder override cleared.', 'Speaker Sprites');
        } catch (error) {
            warnOnce('Could not clear the costume override.', error);
        }
    });

    updateModeUi();
}

/* -------------------------------------------------------------------------------------------------- */
/* Entry point                                                                                        */
/* -------------------------------------------------------------------------------------------------- */

async function init() {
    if (state.initialized) return;
    state.initialized = true;
    loadSettings();
    await initSettingsUi();
    registerEvents();
    console.log(LOG, 'Loaded.');
}

// Guarded so the pure helpers can be imported in Node (unit tests) without SillyTavern / jQuery.
if (typeof jQuery !== 'undefined' && typeof SillyTavern !== 'undefined') {
    jQuery(init);
}
