// ==============================
// backend.js - API REST + Bot de Telegram (UNIFICADO)
// Versión completa - CON TODOS LOS ENDPOINTS DE ADMIN
// Incluye manejo robusto de errores para la columna bonus_cup
// ==============================

require('dotenv').config();
const express = require('express');
const multer = require('multer');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const axios = require('axios');
const cors = require('cors');
const moment = require('moment-timezone');

// ========== MÓDULO COMPARTIDO DE CANONIZACIÓN ==========
const {
    normalizeParleValue,
    canonizeItems,
    canonizeItemsWithCurrency,
    canonizeItemsForCrossResolution,
    setsIntersect
} = require('./shared/canonization');

// ========== IMPORTAR BOT DE TELEGRAM ==========
let bot; 
let botInfo = { username: 'bot', first_name: 'Bot' };
// Tracking cross-channel por elementos canónicos (intersección)
if (!global.resolvedWebCanon) global.resolvedWebCanon = new Map();
if (!global.resolvedBotCanon) global.resolvedBotCanon = new Map();

// ======== == CONFIGURACIÓN DESDE .ENV ==========
const SECURITY = process.env.AUTH;
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = process.env.ADMIN_IDS ? process.env.ADMIN_IDS.split(',').map(id => parseInt(id.trim())) : [];
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BONUS_CUP_DEFAULT = parseFloat(process.env.BONUS_CUP_DEFAULT) || 0;
const WEBAPP_URL = process.env.WEBAPP_URL || `http://localhost:${PORT}`;
const TIMEZONE = process.env.TIMEZONE || 'America/Havana';
const BOT_LAUNCH_MAX_RETRIES = parseInt(process.env.BOT_LAUNCH_MAX_RETRIES || '0', 10); // 0 = infinito
const BOT_LAUNCH_RETRY_BASE_MS = parseInt(process.env.BOT_LAUNCH_RETRY_BASE_MS || '5000', 10);
const BOT_LAUNCH_RETRY_MAX_MS = parseInt(process.env.BOT_LAUNCH_RETRY_MAX_MS || '120000', 10);
const RENDER_URL = process.env.RENDER_URL || '';

// ========== INICIALIZAR SUPABASE ==========
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ========== INICIALIZAR EXPRESS ==========
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'webapp')));
// Fotos de la web (fondo, etc.) servidas desde la carpeta Assets del proyecto
app.use('/Assets', express.static(path.join(__dirname, 'Assets')));

// ========== CONFIGURACIÓN DE MULTER ==========
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB
});

// Límites para adjuntos enviados por admin (independientes de los depósitos).
const MAX_FILES = 5;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const PHOTO_LIMIT = 10 * 1024 * 1024;
const SEND_DELAY_MS = 1100;

// Storage acotado: aborta en cuanto se supera el total permitido, en lugar de
// bufferedar toda la petición y comprobar el tamaño después.
const adminFileStorage = {
    _handleFile(req, file, cb) {
        const chunks = [];
        let size = 0;
        let done = false;
        const accumulated = Number(req.adminUploadBytes || 0);

        const fail = (code) => {
            if (done) return;
            done = true;
            const err = new Error(code === 'LIMIT_FILE_SIZE'
                ? 'El archivo supera el límite (20 MB)'
                : 'El total de archivos supera el límite (50 MB)');
            err.code = code;
            cb(err);
        };

        file.stream.on('data', (chunk) => {
            if (done) return;
            size += chunk.length;
            if (size > MAX_FILE_BYTES) return fail('LIMIT_FILE_SIZE');
            if (accumulated + size > MAX_TOTAL_BYTES) return fail('LIMIT_TOTAL_SIZE');
            chunks.push(chunk);
        });
        file.stream.on('limit', () => fail('LIMIT_FILE_SIZE'));
        file.stream.on('error', (err) => {
            if (!done) { done = true; cb(err); }
        });
        file.stream.on('end', () => {
            if (done) return;
            done = true;
            req.adminUploadBytes = accumulated + size;
            cb(null, { buffer: Buffer.concat(chunks, size) });
        });
    },
    _removeFile(req, file, cb) {
        delete file.buffer;
        cb(null);
    }
};

const uploadAdminFiles = multer({
    storage: adminFileStorage,
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES }
});
const uploadAdminFilesArray = uploadAdminFiles.array('files', MAX_FILES);

// ========== MAPA DE REGIONES CON EMOJIS ==========
const regionMap = {
    'Florida': { key: 'florida', emoji: '🦩' },
    'Georgia': { key: 'georgia', emoji: '🍑' },
    'Nueva York': { key: 'newyork', emoji: '🗽' }
};

async function killBotPendingsByCanon(userId, canonSet, sessionId = null, betType = null, lottery = null) {
    try {
        const uidNum = Number(userId);
        if (!uidNum || !canonSet || canonSet.size === 0) return;
        const botInst = require('./bot.js');
        const botRef = botInst.default || botInst;
        if (!botRef) return;
        // Limpiar entradas del mapa del bot con intersección
        try {
            if (botRef.pendingLimitModals && typeof botRef.pendingLimitModals.forEach === 'function') {
                for (const [key, entry] of botRef.pendingLimitModals.entries()) {
                    try {
                        const entryUid = Number(entry?.fromId || entry?.uid || key);
                        if (entryUid !== uidNum) continue;
                        // Solo invalidar si es la misma lotería y mismo tipo de jugada
                        if (lottery && entry.lottery !== lottery) continue;
                        if (betType && entry.betType !== betType) continue;
                        const entryCanon = entry?.canon ? new Set(entry.canon) : null;
                        if (!entryCanon || entryCanon.size === 0) continue;
                        if (setsIntersect(canonSet, entryCanon)) {
                            // Calcular números restantes en el modal del bot que NO están en canonSet de la web
                            const remainingCanon = new Set([...entryCanon].filter(x => !canonSet.has(x)));

                            if (remainingCanon.size === 0) {
                                // TODOS los números fueron completados por web -> eliminar modal con mensaje
                                await editMessageToCompleted(entry.chatId, entry.messageId, botRef);
                                botRef.pendingLimitModals.delete(key);
                            } else {
                                // HAY números restantes -> ACTUALIZAR modal para mostrar solo los restantes
                                await updateBotModalToRemaining(entry.chatId, entry.messageId, remainingCanon, entry, botRef, sessionId, uidNum, key);
                            }
                        }
                    } catch (e) {}
                }
            }
        } catch (e) {}
        // Limpiar sesiones del bot (solo para números completados, no para los restantes)
        try {
            if (botRef.localSession && typeof botRef.localSession.getSession === 'function') {
                // Intentar claves comunes
                const candidates = [];
                if (sessionId) candidates.push(sessionId + ':' + uidNum);
                candidates.push(uidNum + ':' + uidNum);
                for (const cKey of candidates) {
                    try {
                        const sess = botRef.localSession.getSession(cKey);
                        if (sess) {
                            // Solo invalidar si es la misma lotería y mismo tipo de jugada
                            if (lottery && sess.lottery !== lottery) continue;
                            if (betType && sess.betType !== betType) continue;
                            let changed = false;
                            if (sess.pendingBetOverride) {
                                const sc = sess.pendingBetOverride?.canon ? new Set(sess.pendingBetOverride.canon) : canonizeItems(sess.pendingBetOverride.items, sess.pendingBetOverride.betType || betType);
                                if (setsIntersect(canonSet, sc)) { delete sess.pendingBetOverride; changed = true; }
                            }
                            if (sess.pendingMaxedOverride) {
                                const sc2 = sess.pendingMaxedOverride?.canon ? new Set(sess.pendingMaxedOverride.canon) : canonizeItems(sess.pendingMaxedOverride.items, sess.pendingMaxedOverride.betType || betType);
                                if (setsIntersect(canonSet, sc2)) { delete sess.pendingMaxedOverride; changed = true; }
                            }
                            if (changed && typeof botRef.localSession.saveSession === 'function') {
                                await botRef.localSession.saveSession(cKey, sess);
                            }
                        }
                    } catch (e) {}
                }
            }
        } catch (e) {}
    } catch (e) {}
}

// Edita el mensaje del modal a "completada desde la Web-App" y quita los botones
async function editMessageToCompleted(chatId, messageId, botRef) {
    try {
        if (botRef.telegram && chatId && messageId) {
            await botRef.telegram.editMessageText(chatId, messageId, undefined, String.fromCharCode(10060) + ' Esta apuesta ya fue completada desde la Web-App.', { reply_markup: { inline_keyboard: [] } });
        }
    } catch (e) {}
}

// Actualiza el modal del bot para mostrar solo los números restantes
async function updateBotModalToRemaining(chatId, messageId, remainingCanon, entry, botRef, sessionId, uidNum, modalKey) {
    try {
        if (!botRef.localSession || typeof botRef.localSession.getSession !== 'function') return;
        if (!sessionId) return;

        // Buscar la sesión del usuario
        const candidates = [sessionId + ':' + uidNum, uidNum + ':' + uidNum];
        let sess = null;
        let sessKey = null;
        for (const cKey of candidates) {
            try {
                const s = botRef.localSession.getSession(cKey);
                if (s) { sess = s; sessKey = cKey; break; }
            } catch (e) {}
        }
        if (!sess) return;

        // Determinar qué override usar según el tipo de modal
        const isBetOverride = entry.type === 'bet_override';
        const overrideKey = isBetOverride ? 'pendingBetOverride' : 'pendingMaxedOverride';
        const override = sess[overrideKey];
        if (!override) return;

        // Filtrar items para mantener solo los números restantes
        const betType = override.betType || entry.betType;
        const filteredItems = override.items.filter(item => {
            const num = betType === 'parle'
                ? (typeof normalizeParleValue === 'function' ? normalizeParleValue(item.numero) : item.numero)
                : item.numero;
            return remainingCanon.has(String(num).trim());
        });

        if (filteredItems.length === 0) {
            // No quedan items válidos, eliminar modal
            await editMessageToCompleted(chatId, messageId, botRef);
            botRef.pendingLimitModals.delete(modalKey);
            delete sess[overrideKey];
            if (typeof botRef.localSession.saveSession === 'function') {
                await botRef.localSession.saveSession(sessKey, sess);
            }
            return;
        }

        // Actualizar el override en la sesión con los items filtrados
        override.items = filteredItems;
        override.canon = Array.from(remainingCanon);
        if (typeof botRef.localSession.saveSession === 'function') {
            await botRef.localSession.saveSession(sessKey, sess);
        }

        // Actualizar el canon en pendingLimitModals
        entry.canon = Array.from(remainingCanon);

        // Recalcular el texto del modal según el tipo
        let newText = '';
        if (isBetOverride) {
            // Modal de recorte/omisión (bet_override)
            const admissibleLines = admissibleLinesForNumbers(filteredItems, betType, override.exceedData);
            const isSingleOne = admissibleLines.length === 1
                && /:\s*1\.00 (CUP|USD)\.$/.test(admissibleLines[0]);
            const question = isSingleOne ? '¿Deseas apostárselo?' : '¿Deseas apostárselos?';
            const admissibleLine = admissibleLines.length > 0 ? `\n\n${admissibleLines.join('\n')}` : '';
            newText = `${override.error}${admissibleLine}\n${question}`;
        } else {
            // Modal de números al máximo (bet_maxed)
            const maxed = maxedExceeders(override.exceedData, null);
            // Filtrar maxed para solo incluir números que están en remainingCanon
            const filteredMaxed = {
                cup: maxed.cup.filter(n => remainingCanon.has(String(n))),
                usd: maxed.usd.filter(n => remainingCanon.has(String(n)))
            };
            const maxedText = maxedNoticeText(betType, filteredMaxed, override.exceedData, { esEdicion: false });
            if (maxedText) {
                newText = maxedText;
            } else {
                // Si no hay números maxed en los restantes, volver al flujo normal de límite
                const admissibleLines = admissibleLinesForNumbers(filteredItems, betType, override.exceedData);
                const isSingleOne = admissibleLines.length === 1
                    && /:\s*1\.00 (CUP|USD)\.$/.test(admissibleLines[0]);
                const question = isSingleOne ? '¿Deseas apostárselo?' : '¿Deseas apostárselos?';
                const admissibleLine = admissibleLines.length > 0 ? `\n\n${admissibleLines.join('\n')}` : '';
                newText = `${override.error}${admissibleLine}\n${question}`;
            }
        }

        // Editar el mensaje en Telegram
        if (botRef.telegram && chatId && messageId) {
            const omitLabel = betType === 'centena' ? '❌ No, omitirla(s)' : '❌ No, omitirlo(s)';
            const acceptLabel = isBetOverride ? '✅ Sí, apostar' : '✅ Sí, continuar';
            const callbackReject = isBetOverride ? 'bet_override_reject' : 'bet_maxed_abort';
            const callbackAccept = isBetOverride ? 'bet_override_accept' : 'bet_maxed_accept';
            await botRef.telegram.editMessageText(chatId, messageId, undefined, newText, {
                reply_markup: {
                    inline_keyboard: [[
                        { text: omitLabel, callback_data: callbackReject },
                        { text: acceptLabel, callback_data: callbackAccept }
                    ]]
                }
            });
        }
    } catch (e) {
        console.error('[Backend] Error actualizando modal a números restantes:', e);
        // En caso de error, fallback: eliminar modal con mensaje de completado
        try { await editMessageToCompleted(chatId, messageId, botRef); } catch (e2) {}
        try { botRef.pendingLimitModals.delete(modalKey); } catch (e2) {}
    }
}

function isAdmin(userId) {
    return ADMIN_IDS.includes(Number(userId));
}

// ========== SISTEMA DE ROLES ADMINISTRATIVOS ==========
let rolesCache = { depositApprovers: [], withdrawApprovers: [], scheduleManagers: [], userManagers: [], userDeleters: [], activitySelf: [], sessionExporters: [], lastFetch: 0 };
const ROLES_CACHE_TTL = 60000;

async function refreshRolesCache() {
    try {
        const { data } = await supabase.from('admin_roles').select('telegram_id, role');
        rolesCache.depositApprovers = data?.filter(r => r.role === 'deposit_approver').map(r => Number(r.telegram_id)) || [];
        rolesCache.withdrawApprovers = data?.filter(r => r.role === 'withdraw_approver').map(r => Number(r.telegram_id)) || [];
        rolesCache.scheduleManagers = data?.filter(r => r.role === 'schedule_manager').map(r => Number(r.telegram_id)) || [];
        rolesCache.userManagers = data?.filter(r => r.role === 'user_manager').map(r => Number(r.telegram_id)) || [];
        rolesCache.userDeleters = data?.filter(r => r.role === 'user_deleter').map(r => Number(r.telegram_id)) || [];
        rolesCache.activitySelf = data?.filter(r => r.role === 'activity_self').map(r => Number(r.telegram_id)) || [];
        rolesCache.sessionExporters = data?.filter(r => r.role === 'session_exporter').map(r => Number(r.telegram_id)) || [];
        rolesCache.lastFetch = Date.now();
    } catch (e) {
        console.error('Error refreshing roles cache:', e);
    }
}

async function ensureRolesCache() {
    if (Date.now() - rolesCache.lastFetch > ROLES_CACHE_TTL) await refreshRolesCache();
}

async function getUserRoles(userId) {
    await ensureRolesCache();
    const id = Number(userId);
    const roles = [];
    if (rolesCache.depositApprovers.includes(id)) roles.push('deposit_approver');
    if (rolesCache.withdrawApprovers.includes(id)) roles.push('withdraw_approver');
    if (rolesCache.scheduleManagers.includes(id)) roles.push('schedule_manager');
    if (rolesCache.userManagers.includes(id)) roles.push('user_manager');
    if (rolesCache.userDeleters.includes(id)) roles.push('user_deleter');
    if (rolesCache.activitySelf.includes(id)) roles.push('activity_self');
    if (rolesCache.sessionExporters.includes(id)) roles.push('session_exporter');
    return roles;
}

async function hasRole(userId, role) {
    await ensureRolesCache();
    const id = Number(userId);
    if (isAdmin(userId)) return true; // super admins have all roles
    switch (role) {
        case 'withdraw_approver': return rolesCache.withdrawApprovers.includes(id);
        case 'deposit_approver': return rolesCache.depositApprovers.includes(id);
        case 'schedule_manager': return rolesCache.scheduleManagers.includes(id);
        case 'user_manager': return rolesCache.userManagers.includes(id);
        case 'user_deleter': return rolesCache.userDeleters.includes(id);
        case 'activity_self': return rolesCache.activitySelf.includes(id);
        case 'session_exporter': return rolesCache.sessionExporters.includes(id);
        default: return false;
    }
}

async function hasAnyRole(userId) {
    if (isAdmin(userId)) return true;
    const roles = await getUserRoles(userId);
    return roles.length > 0;
}

async function hasAdminRoles(userId) {
    const roles = await getUserRoles(userId);
    return roles.length > 0;
}

async function requireAdminOrRole(req, res, next, allowedRoles = []) {
    let userId = req.verifiedTelegramId || req.body.userId || req.query.userId || req.headers['x-telegram-id'];
    if (!userId) return res.status(403).json({ error: 'No autorizado: falta userId' });
    if (isAdmin(userId)) return next();
    for (const role of allowedRoles) {
        if (await hasRole(userId, role)) return next();
    }
    return res.status(403).json({ error: 'No tienes permisos para esta acción' });
}

// ========== SEGUIMIENTO DE NOTIFICACIONES (para reflejar decisiones web ↔ bot) ==========
const pendingNotifications = new Map(); // key: "deposit_{id}" o "withdraw_{id}" -> [{chatId, messageId}]

// `excludeChatId`: si se indica, a ese admin NO se le cambia el texto de la
// notificación (no debe ver el aviso de una acción que él mismo ejecutó); solo
// se le quitan los botones. A los demás sí se les actualiza el texto.
async function updatePendingNotifications(key, statusText, excludeChatId) {
    const entries = pendingNotifications.get(key);
    if (!entries) return;
    for (const { chatId, messageId } of entries) {
        if (excludeChatId != null && Number(chatId) === Number(excludeChatId)) {
            // Solo quitar los botones, sin tocar el texto de la solicitud.
            try {
                await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageReplyMarkup`, {
                    chat_id: chatId,
                    message_id: messageId,
                    reply_markup: { inline_keyboard: [] }
                });
            } catch (e) {}
            continue;
        }
        try {
            await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
                chat_id: chatId,
                message_id: messageId,
                text: statusText,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [] }
            });
        } catch (e) {}
    }
    pendingNotifications.delete(key);
}

// ========== LOCK POR USUARIO PARA APUESTAS CONCURRENTES ==========
const userBetLocks = new Map();
async function withUserBetLock(userId, fn) {
    while (userBetLocks.has(userId)) await userBetLocks.get(userId);
    let resolve;
    const p = new Promise(r => resolve = r);
    userBetLocks.set(userId, p);
    try { return await fn(); }
    finally { userBetLocks.delete(userId); resolve(); }
}

// Almacén de idempotencia para transferencias (evita doble proceso)
const transferIdempotencyStore = new Map();
const IDEMPOTENCY_TTL = 5 * 60 * 1000; // 5 minutos
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of transferIdempotencyStore) {
        if (now - entry.timestamp > IDEMPOTENCY_TTL) transferIdempotencyStore.delete(key);
    }
}, 60 * 1000);

// Precargar caché al inicio
refreshRolesCache();

function formatHour12(hourDecimal) {
    const totalMinutes = Math.round(hourDecimal * 60);
    const h = Math.floor(totalMinutes / 60) % 12 || 12;
    const m = totalMinutes % 60;
    const ampm = totalMinutes < 720 ? 'AM' : 'PM';
    return `${h}:${m.toString().padStart(2, '0')} ${ampm}`;
}

function formatHourDecimal(hourDecimal) {
    const h = Math.floor(hourDecimal);
    const m = Math.round((hourDecimal - h) * 60);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
}

async function isWithdrawTime() {
    // El horario programado siempre es la prioridad
    const start = await getWithdrawTimeStart();
    const end = await getWithdrawTimeEnd();
    const now = moment.tz(TIMEZONE);
    const currentHour = now.hour() + now.minute() / 60;

    // Si estamos dentro del horario → abierto, siempre (sin importar override)
    if (currentHour >= start && currentHour < end) return true;

    // Fuera del horario → solo si hay un override manual 'open'
    const { data: overrideData } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'withdraw_manual_override')
        .single();
    const override = overrideData?.value || 'none';

    return override === 'open';
}

async function getReferralCommissionRate() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'referral_commission_rate')
        .single();
    return data ? parseFloat(data.value) : 0;
}

async function getBonusCupDefault() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'bonus_cup_default')
        .single();
    return data ? parseFloat(data.value) : 0;
}

function escapeHTML(text) {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Avisos a admins: muestra el @ de Telegram como enlace clicable y, si el usuario
// no tiene @, cae al ID numérico (comportamiento anterior).
function userTagLink(username, telegramId) {
    const label = username ? `@${escapeHTML(username)}` : String(telegramId);
    return `<a href="tg://user?id=${telegramId}">${label}</a>`;
}

// ========== EXPORTACIÓN DE JUGADAS DE SESIÓN (HTML + ENLACE POR TOKEN ALEATORIO) ==========
// Cada vez que se genera un enlace se crea un token aleatorio nuevo y se guarda en la BD,
// de modo que solo el enlace más reciente de la sesión es válido.
function generateSessionExportToken() {
    return crypto.randomBytes(16).toString('hex');
}

function exportTokenToUrl(sessionId, token, download = false) {
    const key = encodeURIComponent(getBotUsernameParam());
    return `${WEBAPP_URL}/export-session/${sessionId}?${key}=${token}${download ? '&download=1' : ''}`;
}

// Nombre de parámetro del enlace de apuestas: usa el nombre real del bot
// (first_name de BotFather, sincronizado vía getMe) para ocultar la palabra
// "token" del enlace. Se codifica con encodeURIComponent al armar el URL.
function getBotUsernameParam() {
    if (botInfo && botInfo.first_name) return botInfo.first_name;
    return 'bot';
}

// Obtiene el nombre del bot vía getMe() cada vez (sin cache)
async function ensureBotInfo() {
    try {
        if (bot && bot.telegram && typeof bot.telegram.getMe === 'function') {
            const info = await bot.telegram.getMe();
            if (info && info.first_name) {
                botInfo = info;
            }
        }
    } catch (e) {
        console.error('[Backend] Error obteniendo nombre del bot via getMe():', e?.message || e);
    }
    return botInfo || { first_name: '4pu3$t4$Qva®' };
}

async function buildSessionExportUrl(sessionId, download = false) {
    await ensureBotInfo();

    // Reutilizar el token existente si la sesión ya tiene uno válido, para que
    // el primer enlace generado siga funcionando. Solo se crea uno nuevo si
    // la sesión aún no tiene token.
    const { data: existing } = await supabase
        .from('lottery_sessions')
        .select('export_token')
        .eq('id', sessionId)
        .single();

    let token = existing?.export_token || null;
    if (!token) {
        token = generateSessionExportToken();
        await supabase
            .from('lottery_sessions')
            .update({ export_token: token })
            .eq('id', sessionId);
    }
    return exportTokenToUrl(sessionId, token, download);
}

// ========== JUGADAS DEL DÍA (REPORTE DIARIO A ADMINS) ==========
// El token diario se guarda en app_config con key `daily_report_token_{date}` para que
// el enlace del reporte siga válido (misma idea que export_token de las sesiones).
async function getDailyReportToken(date, createIfMissing = false) {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', `daily_report_token_${date}`)
        .single();
    if (data?.value) return data.value;
    if (!createIfMissing) return null;
    const token = generateSessionExportToken();
    await supabase
        .from('app_config')
        .upsert({ key: `daily_report_token_${date}`, value: token }, { onConflict: 'key' });
    return token;
}

function dailyReportUrl(date, token, download = false) {
    const key = encodeURIComponent(getBotUsernameParam());
    return `${WEBAPP_URL}/reporte-dia/${date}?${key}=${token}${download ? '&download=1' : ''}`;
}

function turnEmoji(slot) {
    const s = String(slot || '').toLowerCase();
    if (s.includes('mañana')) return '🌅';
    if (s.includes('tarde')) return '☀️';
    if (s.includes('noche')) return '🌙';
    return '';
}

function turnPlainName(slot) {
    return String(slot || '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu, '').replace(/\s+/g, ' ').trim();
}

function lotteryEmoji(lottery) {
    const hit = regionMap[lottery] || Object.values(regionMap).find(r => r.key === String(lottery || '').toLowerCase());
    return hit ? hit.emoji : '🎰';
}

function generateSessionHtml(session, bets, downloadUrl, showDownload = true) {
    // Filas de la tabla (todo el texto del usuario se escapa)
    const rows = (bets || []).map(bet => {
        const user = bet.users || {};
        const userRef = user.username ? '@' + user.username : String(user.telegram_id || bet.user_id);
        const hora = bet.placed_at
            ? new Date(bet.placed_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'America/Havana' })
            : '';
        return `<tr>
            <td style="white-space:normal">
                <span class="user-name">${escapeHTML(user.first_name || user.username || String(bet.user_id))}</span><br>
                <span class="user-sub">${escapeHTML(userRef)}</span>
            </td>
            <td>${escapeHTML(formatBetTypeLabel(bet.bet_type))}</td>
            <td>${escapeHTML(bet.raw_text || '')}</td>
            <td class="num">${(parseFloat(bet.cost_cup) || 0).toFixed(2)}</td>
            <td class="num">${(parseFloat(bet.cost_usd) || 0).toFixed(2)}</td>
            <td class="num">${(parseFloat(bet.bonus_used_cup) || 0).toFixed(2)}</td>
            <td>${escapeHTML(hora)}</td>
        </tr>`;
    }).join('');

    const totalCup = (bets || []).reduce((s, b) => s + (parseFloat(b.cost_cup) || 0), 0);
    const totalUsd = (bets || []).reduce((s, b) => s + (parseFloat(b.cost_usd) || 0), 0);
    const vacio = !bets || bets.length === 0;
    const betsCount = (bets || []).length;
    const betsCountLabel = `${betsCount} ${betsCount === 1 ? 'apuesta' : 'apuestas'}`;
    const turnoTitle = ['Turno', turnEmoji(session.time_slot), turnPlainName(session.time_slot)].filter(Boolean).join(' ').trim();

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(session.lottery)} - ${escapeHTML(session.time_slot)} - ${escapeHTML(session.date)}</title>
<style>
    body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 16px; background: #f3f4f6; color: #111; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .sub { color: #4b5563; margin: 0 0 12px; font-size: 14px; }
    .total { background: #16a34a; color: #fff; padding: 10px 12px; border-radius: 8px; margin: 12px 0; font-size: 15px; }
    .wrap { background: #fff; border-radius: 10px; overflow-x: auto; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
    table { width: 100%; border-collapse: collapse; min-width: 560px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e5e7eb; text-align: left; font-size: 13px; white-space: nowrap; }
    th { background: #111827; color: #fff; }
    tr:nth-child(even) { background: #f9fafb; }
    .num { text-align: right; }
    .empty { text-align: center; padding: 32px 24px; color: #6b7280; font-size: 15px; background: #fff; border-radius: 10px; margin-top: 12px; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
    .user-sub { font-size: 11px; color: #4b5563; }
    .download { display: block; margin-top: 16px; text-align: center; background: #2563eb; color: #fff; padding: 12px 16px; border-radius: 8px; text-decoration: none; font-size: 15px; }
</style>
</head>
<body>
    <h1>${lotteryEmoji(session.lottery)} ${escapeHTML(session.lottery)} — ${escapeHTML(turnoTitle)}</h1>
    <p class="sub">📅 ${escapeHTML(session.date)} · ${betsCountLabel}</p>
    ${vacio ? `<div class="empty">ℹ️ No hubo jugadas en esta sesión</div>` : `
    <div class="total">💰 Total: ${totalCup.toFixed(2)} CUP / ${totalUsd.toFixed(2)} USD</div>
    <div class="wrap">
        <table>
            <thead>
                <tr><th>Usuario</th><th>Tipo</th><th>Jugadas</th><th class="num">CUP</th><th class="num">USD</th><th class="num">Bono</th><th>Hora</th></tr>
            </thead>
            <tbody>
                ${rows}
            </tbody>
        </table>
    </div>`}
    ${showDownload ? `<a class="download" href="${escapeHTML(downloadUrl)}" download="${escapeHTML(session.lottery)}_${escapeHTML(session.time_slot)}_${escapeHTML(session.date)}.html" target="_parent">📥 Descargar archivo</a>` : ''}
</body>
</html>`;
}

// Formato de monto estilo cubano: 1240 -> "1.240,00" (punto de miles, coma decimal)
function formatMoney(n) {
    const parts = Number(n || 0).toFixed(2).split('.');
    return parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + parts[1];
}

// Orden estable para el reporte diario: Florida, Georgia, Nueva York; Mañana, Tarde, Noche
const DAILY_REPORT_REGIONS = Object.keys(regionMap);
const DAILY_REPORT_SLOTS = ['🌅 Mañana', '☀️ Tarde', '🌙 Noche'];

function generateDailyBetsHtml(date, sessions, downloadUrl, showDownload = true) {
    const matchDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
    const readableDate = matchDate ? `${matchDate[3]}/${matchDate[2]}/${matchDate[1]}` : String(date || '');

    const rows = (sessions || []).map(s => {
        const cup = (s.bets || []).filter(b => (parseFloat(b.cost_cup) || 0) > 0);
        const usd = (s.bets || []).filter(b => (parseFloat(b.cost_usd) || 0) > 0);
        const region = regionMap[s.lottery];
        const label = `${region?.emoji || '🎰'} ${escapeHTML(s.lottery)} · ${escapeHTML(turnPlainName(s.time_slot))} ${turnEmoji(s.time_slot)}`;
        return {
            session: s,
            label,
            cup,
            usd,
            sumCup: cup.reduce((acc, b) => acc + (parseFloat(b.cost_cup) || 0), 0),
            sumUsd: usd.reduce((acc, b) => acc + (parseFloat(b.cost_usd) || 0), 0)
        };
    });

    const sortIndex = r => {
        const reg = DAILY_REPORT_REGIONS.indexOf(r.session.lottery);
        const slot = DAILY_REPORT_SLOTS.indexOf(r.session.time_slot);
        return (reg < 0 ? 99 : reg) * 10 + (slot < 0 ? 99 : slot);
    };
    rows.sort((a, b) => sortIndex(a) - sortIndex(b));

    const vacio = !rows.some(r => r.cup.length > 0 || r.usd.length > 0);

    const totalCupCount = rows.reduce((acc, r) => acc + r.cup.length, 0);
    const totalCup = rows.reduce((acc, r) => acc + r.sumCup, 0);
    const totalUsdCount = rows.reduce((acc, r) => acc + r.usd.length, 0);
    const totalUsd = rows.reduce((acc, r) => acc + r.sumUsd, 0);

    const rowHtml = rows.map(r => `<tr>
                    <td>${r.label}</td>
                    <td class="num">${r.cup.length} / $${formatMoney(r.sumCup)}<span class="count"><br>apuestas en CUP / monto</span></td>
                    <td class="num">${r.usd.length} / $${formatMoney(r.sumUsd)}<span class="count"><br>apuestas en USD / monto</span></td>
                </tr>`).join('\n');

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Jugadas del día - ${escapeHTML(readableDate)}</title>
<style>
    body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 16px; background: #f3f4f6; color: #111; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .sub { color: #4b5563; margin: 0 0 12px; font-size: 14px; }
    .total { background: #16a34a; color: #fff; padding: 10px 12px; border-radius: 8px; margin: 12px 0; font-size: 15px; }
    .wrap { background: #fff; border-radius: 10px; overflow-x: auto; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
    table { width: 100%; border-collapse: collapse; min-width: 560px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e5e7eb; text-align: left; font-size: 13px; white-space: nowrap; }
    th { background: #111827; color: #fff; }
    tr:nth-child(even) { background: #f9fafb; }
    .num { text-align: right; }
    .empty { text-align: center; padding: 32px 24px; color: #6b7280; font-size: 15px; background: #fff; border-radius: 10px; margin-top: 12px; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
    .user-sub { font-size: 11px; color: #4b5563; }
    .tot-row td { background: #16a34a; color: #fff; font-weight: 600; }
    .count { color: #6b7280; font-size: 11px; }
    .download { display: block; margin-top: 16px; text-align: center; background: #2563eb; color: #fff; padding: 12px 16px; border-radius: 8px; text-decoration: none; font-size: 15px; }
</style>
</head>
<body>
    <h1>📊 Jugadas del día</h1>
    <p class="sub">📅 ${escapeHTML(readableDate)} · ${(sessions || []).length} sesiones</p>
    ${vacio ? `<div class="empty">ℹ️ No hubo jugadas en este día</div>` : `
    <div class="wrap">
        <table>
            <thead>
                <tr><th>Sesiones</th><th class="num">Total CUP</th><th class="num">Total USD</th></tr>
            </thead>
            <tbody>
                ${rowHtml}
                <tr class="tot-row">
                    <td>Total</td>
                    <td class="num">${totalCupCount} / $${formatMoney(totalCup)}</td>
                    <td class="num">${totalUsdCount} / $${formatMoney(totalUsd)}</td>
                </tr>
            </tbody>
        </table>
    </div>`}
    ${showDownload ? `<a class="download" href="${escapeHTML(downloadUrl)}" download="Jugadas_del_dia_${escapeHTML(date)}.html" target="_parent">📥 Descargar archivo</a>` : ''}
</body>
</html>`;
}

async function userHasApprovedDeposit(telegramId) {
    try {
        const { count, error } = await supabase
            .from('deposit_requests')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', parseInt(telegramId))
            .eq('status', 'approved');

        if (error) {
            console.error('Error verificando depósitos aprobados:', error);
            return false;
        }

        return (count || 0) > 0;
    } catch (e) {
        console.error('Excepción verificando depósitos aprobados:', e);
        return false;
    }
}

function verifyTelegramWebAppData(initData, botToken) {
    const encoded = decodeURIComponent(initData);
    const arr = encoded.split('&');
    const hashIndex = arr.findIndex(e => e.startsWith('hash='));
    const hash = arr.splice(hashIndex)[0].split('=')[1];
    arr.sort((a, b) => a.localeCompare(b));
    const dataCheckString = arr.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    return computedHash === hash;
}

// Obtener todas las tasas
async function getExchangeRates() {
    const { data } = await supabase
        .from('exchange_rate')
        .select('*')
        .eq('id', 1)
        .single();
    // Defaults realistas (CUP por unidad)
    const DEFAULTS = { rate: 110, rate_usdt: 110, rate_trx: 16, rate_mlc: 110 };
    // Validación: rate debe ser número > 0; si no, usa default y avisa
    const sanitize = (val, def, name) => {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0) {
            console.warn(`[Tasas] ${name} inválido en BD (${val}), usando default ${def}`);
            return def;
        }
        return n;
    };
    return {
        rate: sanitize(data?.rate, DEFAULTS.rate, 'rate (USD)'),
        rate_usdt: sanitize(data?.rate_usdt, DEFAULTS.rate_usdt, 'rate_usdt (USDT)'),
        rate_trx: sanitize(data?.rate_trx, DEFAULTS.rate_trx, 'rate_trx (TRX)'),
        rate_mlc: sanitize(data?.rate_mlc, DEFAULTS.rate_mlc, 'rate_mlc (MLC)')
    };
}

async function getExchangeRateUSD() {
    const rates = await getExchangeRates();
    return rates.rate;
}

async function getExchangeRateUSDT() {
    const rates = await getExchangeRates();
    return rates.rate_usdt;
}

async function getExchangeRateTRX() {
    const rates = await getExchangeRates();
    return rates.rate_trx;
}

async function getExchangeRateMLC() {
    const rates = await getExchangeRates();
    return rates.rate_mlc;
}

async function setExchangeRateUSD(rate) {
    const current = await getExchangeRates();
    const { error } = await supabase
        .from('exchange_rate')
        .upsert({
            id: 1,
            rate: rate ?? current.rate,
            rate_mlc: current.rate_mlc,
            rate_usdt: current.rate_usdt,
            rate_trx: current.rate_trx,
            updated_at: new Date()
        }, { onConflict: 'id' });
    if (error) console.error('[Tasas] Error guardando USD:', error.message);
}

async function setExchangeRateMLC(rate) {
    const current = await getExchangeRates();
    const { error } = await supabase
        .from('exchange_rate')
        .upsert({
            id: 1,
            rate: current.rate,
            rate_mlc: rate ?? current.rate_mlc,
            rate_usdt: current.rate_usdt,
            rate_trx: current.rate_trx,
            updated_at: new Date()
        }, { onConflict: 'id' });

    if (error) {
        return { ok: false, error };
    }

    return { ok: true };
}

async function setExchangeRateUSDT(rate) {
    const current = await getExchangeRates();
    const { error } = await supabase
        .from('exchange_rate')
        .upsert({
            id: 1,
            rate: current.rate,
            rate_mlc: current.rate_mlc,
            rate_usdt: rate ?? current.rate_usdt,
            rate_trx: current.rate_trx,
            updated_at: new Date()
        }, { onConflict: 'id' });
    if (error) console.error('[Tasas] Error guardando USDT:', error.message);
}

async function setExchangeRateTRX(rate) {
    const current = await getExchangeRates();
    const { error } = await supabase
        .from('exchange_rate')
        .upsert({
            id: 1,
            rate: current.rate,
            rate_mlc: current.rate_mlc,
            rate_usdt: current.rate_usdt,
            rate_trx: rate ?? current.rate_trx,
            updated_at: new Date()
        }, { onConflict: 'id' });
    if (error) console.error('[Tasas] Error guardando TRX:', error.message);
}

// Convertir cualquier moneda a CUP
async function convertToCUP(amount, currency) {
    const rates = await getExchangeRates();
    // Fallback USDT: si rate_usdt es inválido (≤1 o difiere >50% de rate), usar rate (≈USD)
    const rateUSDT = rates.rate_usdt;
    const safeRateUSDT = (rateUSDT > 1 && Math.abs(rateUSDT - rates.rate) / rates.rate <= 0.5)
        ? rateUSDT
        : rates.rate;
    switch (String(currency).toUpperCase()) {
        case 'CUP': return amount;
        case 'USD': return amount * rates.rate;
        case 'USDT': return amount * safeRateUSDT;
        case 'TRX': return amount * rates.rate_trx;
        case 'MLC': return amount * rates.rate_mlc;
        default: return 0;
    }
}

// Convertir de CUP a otra moneda
async function convertFromCUP(amountCUP, targetCurrency) {
    const rates = await getExchangeRates();
    const rateUSDT = rates.rate_usdt;
    const safeRateUSDT = (rateUSDT > 1 && Math.abs(rateUSDT - rates.rate) / rates.rate <= 0.5)
        ? rateUSDT
        : rates.rate;
    switch (String(targetCurrency).toUpperCase()) {
        case 'CUP': return amountCUP;
        case 'USD': return amountCUP / rates.rate;
        case 'USDT': return amountCUP / safeRateUSDT;
        case 'TRX': return amountCUP / rates.rate_trx;
        case 'MLC': return amountCUP / rates.rate_mlc;
        default: return 0;
    }
}

async function buildCrossCurrencyDebitPlan(user, amount, currency, rateUSDOverride = null) {
    const cupBalance = parseFloat(user?.cup) || 0;
    const usdBalance = parseFloat(user?.usd) || 0;
    const rateUSD = rateUSDOverride || await getExchangeRateUSD();
    const amountCUP = await convertToCUP(amount, currency);
    const totalAvailableCUP = cupBalance + (usdBalance * rateUSD);

    if (amountCUP <= 0 || totalAvailableCUP < amountCUP) {
        const availableInCurrency = await convertFromCUP(totalAvailableCUP, currency);
        return {
            ok: false,
            amountCUP,
            totalAvailableCUP,
            cupBalance,
            usdBalance,
            rateUSD,
            cupDebit: 0,
            usdDebit: 0,
            errorMessage: `❌ Saldo insuficiente. Disponible: ${availableInCurrency.toFixed(2)} ${currency}.`
        };
    }

    const cupDebit = Math.min(cupBalance, amountCUP);
    const remainingCup = amountCUP - cupDebit;
    const usdDebit = remainingCup > 0 ? (remainingCup / rateUSD) : 0;

    return {
        ok: true,
        amountCUP,
        totalAvailableCUP,
        cupBalance,
        usdBalance,
        rateUSD,
        cupDebit,
        usdDebit
    };
}

async function buildRealBalanceDebitPlan(user, amount, currency, rateUSDOverride = null) {
    const cupBalance = parseFloat(user?.cup) || 0;
    const usdBalance = parseFloat(user?.usd) || 0;
    const rateUSD = rateUSDOverride || await getExchangeRateUSD();
    const parsedAmount = parseFloat(amount) || 0;

    if (currency === 'USD') {
        if (parsedAmount <= 0 || usdBalance < parsedAmount) {
            return {
                ok: false,
                amountCUP: parsedAmount * rateUSD,
                totalAvailableCUP: cupBalance + (usdBalance * rateUSD),
                cupBalance,
                usdBalance,
                rateUSD,
                cupDebit: 0,
                usdDebit: 0,
                errorMessage: `❌ Saldo insuficiente. Disponible: ${usdBalance.toFixed(2)} USD.`
            };
        }

        return {
            ok: true,
            amountCUP: parsedAmount * rateUSD,
            totalAvailableCUP: cupBalance + (usdBalance * rateUSD),
            cupBalance,
            usdBalance,
            rateUSD,
            cupDebit: 0,
            usdDebit: parsedAmount
        };
    }

    return buildCrossCurrencyDebitPlan(user, parsedAmount, currency, rateUSDOverride);
}

// ========== FUNCIÓN GETORCREATEUSER CON MANEJO DE ERROR DE COLUMNA ==========
async function getOrCreateUser(telegramId, firstName = '', username = null, syncUsername = false) {
    try {
        let isNewUser = false;
        let { data: user, error: selectError } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', telegramId)
            .maybeSingle();

        if (selectError) {
            console.error('Error al consultar usuario:', selectError);
            // Devolvemos un objeto por defecto para no romper la app
            return {
                telegram_id: telegramId,
                first_name: firstName,
                username: username,
                bonus_cup: BONUS_CUP_DEFAULT,
                cup: 0,
                usd: 0
            };
        }

        if (!user) {
            try {
                const currentBonusDefault = await getBonusCupDefault();
                const { data: newUser, error: insertError } = await supabase
                    .from('users')
                    .insert({
                        telegram_id: telegramId,
                        first_name: firstName,
                        username: username,
                        bonus_cup: currentBonusDefault,
                        cup: 0,
                        usd: 0,
                        created_at: new Date()
                    })
                    .select()
                    .single();

                if (insertError) {
                    console.error('Error al crear usuario:', insertError);
                    // Si hay error (ej. columna bonus_cup no existe), devolvemos objeto por defecto
                    return {
                        telegram_id: telegramId,
                        first_name: firstName,
                        username: username,
                        bonus_cup: BONUS_CUP_DEFAULT,
                        cup: 0,
                        usd: 0
                    };
                }
                user = newUser;
                isNewUser = true;
                // El mensaje de bienvenida se envía solo en el bot, no aquí
            } catch (insertException) {
                console.error('Excepción al crear usuario:', insertException);
                return {
                    telegram_id: telegramId,
                    first_name: firstName,
                    username: username,
                    bonus_cup: BONUS_CUP_DEFAULT,
                    cup: 0,
                    usd: 0
                };
            }
        } else {
            const updates = {};
            // Sincroniza el @username SOLO cuando la fuente es autoritativa
            // (syncUsername = true, p. ej. /api/auth con el initData de Telegram).
            // Sin ese flag, los endpoints que llaman getOrCreateUser(id) sin
            // username (depósitos, apuestas, transferencias...) borrarían el @.
            //  - Autoritativo: sincroniza en AMBOS sentidos (cambio y eliminación).
            //  - No autoritativo: comportamiento viejo, solo actualiza si llega un @.
            if (syncUsername) {
                const incoming = (typeof username === 'string' && username.trim() !== '') ? username : null;
                if ((user.username || null) !== incoming) {
                    updates.username = incoming;
                }
            } else if (username && user.username !== username) {
                updates.username = username;
            }
            if (firstName && user.first_name !== firstName) {
                updates.first_name = firstName;
            }
            if (Object.keys(updates).length > 0) {
                try {
                    await supabase
                        .from('users')
                        .update(updates)
                        .eq('telegram_id', telegramId);
                    // Reflejar el cambio en el objeto devuelto para esta misma request.
                    Object.assign(user, updates);
                } catch (e) {
                    console.error('Error actualizando perfil:', e);
                }
            }
        }
        // Migrar el bono al saldo principal solo si el usuario ya tuvo al menos
        // un depósito aprobado.
        try {
            const cupAmt = parseFloat(user.cup) || 0;
            const bonusAmt = parseFloat(user.bonus_cup) || 0;
            const hasApprovedDeposit = await userHasApprovedDeposit(telegramId);
            if (hasApprovedDeposit && bonusAmt > 0) {
                const newCup = cupAmt + bonusAmt;
                await supabase.from('users').update({ cup: newCup, bonus_cup: 0, bonus_updated_by_admin: null, updated_at: new Date() }).eq('telegram_id', telegramId);
                user.cup = newCup;
                user.bonus_cup = 0;
            }
        } catch (e) {
            console.error('Error migrando bono por saldo existente:', e);
        }
        
        // Migrar bono automáticamente si alcanza el mínimo de depósito en CUP
        try {
            const cupAmt2 = parseFloat(user.cup) || 0;
            const bonusAmt2 = parseFloat(user.bonus_cup) || 0;
            if (bonusAmt2 > 0) {
                const minDepCUP = await getMinDepositCUP();
                if (bonusAmt2 >= minDepCUP - 0.001) {
                    const newCup2 = cupAmt2 + bonusAmt2;
                    await supabase.from('users').update({
                        cup: newCup2,
                        bonus_cup: 0,
                        bonus_updated_by_admin: null,
                        updated_at: new Date()
                    }).eq('telegram_id', telegramId);
                    user.cup = newCup2;
                    user.bonus_cup = 0;
                }
            }
        } catch (e) {
            console.error('Error migrando bono por umbral mínimo:', e);
        }

        if (user && typeof user === 'object') {
            user.__isNewUser = isNewUser;
        }

        return user;
    } catch (e) {
        console.error('Error grave en getOrCreateUser:', e);
        return {
            telegram_id: telegramId,
            first_name: firstName,
            username: username,
            bonus_cup: BONUS_CUP_DEFAULT,
            cup: 0,
            usd: 0
        };
    }
}

async function getWithdrawTimeStart() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'withdraw_time_start')
        .single();
    return data ? parseFloat(data.value) : 22;
}

async function getWithdrawTimeEnd() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'withdraw_time_end')
        .single();
    return data ? parseFloat(data.value) : 23.5;
}

async function getManualOverrideExpiry() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'withdraw_manual_override_expiry')
        .single();
    return data ? new Date(data.value) : null;
}

async function setManualOverrideExpiry(date) {
    await supabase
        .from('app_config')
        .upsert({ key: 'withdraw_manual_override_expiry', value: date.toISOString() }, { onConflict: 'key' });
}

async function clearManualOverrideExpiry() {
    await supabase
        .from('app_config')
        .upsert({ key: 'withdraw_manual_override_expiry', value: null }, { onConflict: 'key' });
}

// ---------- Mínimos de transferencia personalizables ----------
async function getTransferMinCUP() {
    try {
        const { data } = await supabase
            .from('app_config')
            .select('value')
            .eq('key', 'transfer_min_cup')
            .single();
        return data ? parseFloat(data.value) : null;
    } catch (e) {
        return null;
    }
}

async function getTransferMinUSD() {
    try {
        const { data } = await supabase
            .from('app_config')
            .select('value')
            .eq('key', 'transfer_min_usd')
            .single();
        return data ? parseFloat(data.value) : null;
    } catch (e) {
        return null;
    }
}

// Guardar ambos valores a la vez
async function setTransferMins(minCup, minUsd) {
    if (minCup !== undefined) {
        await supabase
            .from('app_config')
            .upsert({ key: 'transfer_min_cup', value: minCup.toString() }, { onConflict: 'key' });
    }
    if (minUsd !== undefined) {
        await supabase
            .from('app_config')
            .upsert({ key: 'transfer_min_usd', value: minUsd.toString() }, { onConflict: 'key' });
    }
}

async function getMinDepositCUP() {
    try {
        const { data } = await supabase
            .from('deposit_methods')
            .select('min_amount')
            .eq('currency', 'CUP')
            .not('min_amount', 'is', null)
            .order('min_amount', { ascending: true })
            .limit(1);
        if (data && data.length > 0 && data[0].min_amount !== null) {
            return parseFloat(data[0].min_amount);
        }
    } catch (e) {}
    return 0;
}

async function getMinDepositUSD() {
    try {
        const { data: preferred } = await supabase
            .from('deposit_methods')
            .select('min_amount')
            .eq('currency', 'USD')
            .eq('name', 'Tarjeta Clásica')
            .maybeSingle();

        if (preferred && preferred.min_amount !== null) {
            return parseFloat(preferred.min_amount);
        }

        const { data } = await supabase
            .from('deposit_methods')
            .select('min_amount')
            .eq('currency', 'USD')
            .not('min_amount', 'is', null)
            .order('min_amount', { ascending: true })
            .limit(1);

        if (data && data.length > 0 && data[0].min_amount !== null) {
            return parseFloat(data[0].min_amount);
        }
    } catch (e) {}
    return 0;
}

async function updateDepositMinimums() {
    try {
        const cupMin = await getMinDepositCUP();
        if (!cupMin || cupMin <= 0) return;

        const rates = await getExchangeRates();
        const { data: methods } = await supabase
            .from('deposit_methods')
            .select('*');
        if (!methods || methods.length === 0) return;

        for (const method of methods) {
            if (method.currency === 'CUP') continue;

            let rateValue;
            switch (method.currency) {
                case 'USD': rateValue = rates.rate; break;
                case 'USDT': rateValue = rates.rate_usdt; break;
                case 'TRX': rateValue = rates.rate_trx; break;
                case 'MLC': rateValue = rates.rate_mlc; break;
                default: continue;
            }

            if (!rateValue || rateValue <= 0) continue;

            const newMin = Math.round((cupMin / rateValue) * 100) / 100;
            await supabase
                .from('deposit_methods')
                .update({ min_amount: newMin, updated_at: new Date() })
                .eq('id', method.id);
        }
    } catch (e) {
        console.error('[Admin] Error al actualizar mínimos de depósito:', e.message);
    }
}

async function getMinWithdrawUSD() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'min_withdraw_usd')
        .single();
    return data ? parseFloat(data.value) : 1.0;
}

async function setMinWithdrawUSD(value) {
    await supabase
        .from('app_config')
        .upsert({ key: 'min_withdraw_usd', value: value.toString() }, { onConflict: 'key' });
}

// Parsear monto con moneda (ej: "500 cup", "10 usdt")
function parseAmountWithCurrency(text) {
    const trimmed = text.replace(',', '.').trim();
    const lower = trimmed.toLowerCase();
    const match = lower.match(/^(\d+(?:\.\d+)?)\s*(cup|usd|usdt|trx|mlc)$/);
    if (!match) return null;
    const rawCurrency = trimmed.slice(match[1].length).trim();
    return {
        amount: parseFloat(match[1]),
        currency: rawCurrency.toUpperCase()
    };
}

function expandDTNumbers(token, betType) {
    const match = String(token || '').trim().toUpperCase().match(/^([DT])(\d)$/);
    if (!match) return [];

    const prefix = match[1];
    const digit = match[2];

    if (betType === 'fijo' || betType === 'corridos') {
        const out = [];
        for (let i = 0; i <= 9; i++) {
            out.push(prefix === 'D' ? `${digit}${i}` : `${i}${digit}`);
        }
        return out;
    }

    return [];
}

// Desglose unificado del número ganador de 7 dígitos.
// Los "corridos" solo salen de los EXTREMOS de la cuarteta (DE y FG);
// el par intermedio (EF) NO es un corrido y el "fijo" es el final de la
// centena y NO es un corrido.
// Los "parles" conservan el comportamiento original: combinaciones de
// [fijo, DE, FG] (fijo + primeros 2 de cuarteta + últimos 2 de cuarteta).
function descomponerNumeroGanador(numStr) {
    const clean = String(numStr || '').replace(/\s+/g, '');
    const centena = clean.slice(0, 3);
    const cuarteta = clean.slice(3);
    const fijo = centena.slice(1);
    const de = cuarteta.slice(0, 2);
    const ef = cuarteta.slice(1, 3);
    const fg = cuarteta.slice(2);
    // Corridos (apuesta "corridos"): solo extremos de la cuarteta (DE y FG).
    const corridos = [de, fg];
    // Parles (apuesta "parle"): combinaciones de [fijo, de, fg] (comportamiento original).
    const parles = [
        `${fijo}x${de}`,
        `${fijo}x${fg}`,
        `${de}x${fg}`
    ];
    const normalizedParles = new Set(parles.map(normalizeParleValue).filter(Boolean));
    return { centena, cuarteta, fijo, corridos, parles, normalizedParles };
}

function formatBetTypeLabel(betType) {
    const labels = {
        fijo: 'Fijo',
        corridos: 'Corridos',
        centena: 'Centena',
        parle: 'Parlet'
    };
    return labels[String(betType || '').toLowerCase()] || (betType || 'N/D');
}

// Monto en CUP/USD de un item de apuesta (acepta {cup,usd} o {currency,amount})
function itemMontoCup(item) {
    if (item && item.cup !== undefined) return parseFloat(item.cup) || 0;
    return (item && String(item.currency).toUpperCase() === 'CUP') ? (parseFloat(item.amount) || 0) : 0;
}
function itemMontoUsd(item) {
    if (item && item.usd !== undefined) return parseFloat(item.usd) || 0;
    return (item && String(item.currency).toUpperCase() === 'USD') ? (parseFloat(item.amount) || 0) : 0;
}

// Une una lista de números con "y" antes del último: [1] -> "1", [1,2] -> "1 y 2", [1,2,3] -> "1, 2 y 3"
function joinListWithY(list) {
    const items = list.map(String);
    if (items.length <= 1) return items.join('');
    const allButLast = items.slice(0, -1).join(', ');
    return `${allButLast} y ${items[items.length - 1]}`;
}

// ========== VALIDACIÓN DE LÍMITES ACUMULADOS POR NÚMERO ==========
async function validateBetLimits(items, betType, priceData, { userId, sessionId, excludeBetId } = {}) {
    const maxCup = priceData?.max_cup;
    const maxUsd = priceData?.max_usd;
    if (maxCup === null && maxUsd === null) return { ok: true };

    const typeLabel = (betType === 'fijo' || betType === 'corridos') ? 'número' : formatBetTypeLabel(betType).toLowerCase();
    const article = betType === 'centena' ? 'La' : 'El';

    const numOf = (item) => betType === 'parle'
        ? (normalizeParleValue(item.numero) || item.numero)
        : item.numero;
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);

    const grouped = {};
    const repeated = {};
    for (const item of items) {
        const num = numOf(item);
        const cup = cupOf(item);
        const usd = usdOf(item);
        if (!grouped[num]) grouped[num] = { cup: 0, usd: 0 };
        grouped[num].cup += cup;
        grouped[num].usd += usd;
        repeated[num] = (repeated[num] || 0) + 1;
    }

    const existingTotals = {};
    // Acumular apuestas existentes del mismo usuario/sesión/tipo
    if (userId && sessionId) {
        try {
            let query = supabase
                .from('bets')
                .select('items')
                .eq('user_id', userId)
                .eq('session_id', sessionId)
                .eq('bet_type', betType);
            if (excludeBetId) query = query.neq('id', excludeBetId);
            const { data: existingBets } = await query;
            for (const bet of (existingBets || [])) {
                for (const item of (bet.items || [])) {
                    const num = numOf(item);
                    const cup = cupOf(item);
                    const usd = usdOf(item);
                    if (!existingTotals[num]) existingTotals[num] = { cup: 0, usd: 0 };
                    existingTotals[num].cup += cup;
                    existingTotals[num].usd += usd;
                }
            }
        } catch (e) {
            console.error('Error consultando apuestas existentes para validar límites:', e);
        }
    }

    const cupExceeders = [];
    const usdExceeders = [];
    for (const [num, totals] of Object.entries(grouped)) {
        const ex = existingTotals[num] || { cup: 0, usd: 0 };
        if (maxCup !== null && totals.cup > 0 && totals.cup + (ex.cup || 0) > parseFloat(maxCup)) {
            cupExceeders.push(num);
        }
        if (maxUsd !== null && totals.usd > 0 && totals.usd + (ex.usd || 0) > parseFloat(maxUsd)) {
            usdExceeders.push(num);
        }
    }
    if (cupExceeders.length > 0 || usdExceeders.length > 0) {
        const allNums = [...new Set([...cupExceeders, ...usdExceeders])].sort((a, b) => {
            const na = parseInt(a, 10);
            const nb = parseInt(b, 10);
            if (!isNaN(na) && !isNaN(nb)) return na - nb;
            return a.localeCompare(b);
        });
        const isPlural = allNums.length > 1;
        let label;
        if (isPlural) {
            const pluralArticle = article === 'La' ? 'Las' : 'Los';
            const pluralType = typeLabel === 'número' ? 'números' : typeLabel === 'centena' ? 'centenas' : typeLabel === 'parlet' ? 'parlets' : typeLabel;
            label = `${pluralArticle} ${pluralType}`;
        } else {
            label = `${article} ${typeLabel}`;
        }
        const verb = isPlural ? 'exceden' : 'excede';
        const maxParts = [];
        if (cupExceeders.length > 0) maxParts.push(`${parseFloat(maxCup).toFixed(2)} CUP`);
        if (usdExceeders.length > 0) maxParts.push(`${parseFloat(maxUsd).toFixed(2)} USD`);
        // La confirmación de "apostar hasta el máximo" aplica si al menos uno de
        // los números excedidos aún no está al máximo por jugadas anteriores
        // (esos sí pueden recortarse/omitirse).
        const alreadyMaxed = (num) => {
            const ex = existingTotals[num] || { cup: 0, usd: 0 };
            const cupRoom = cupExceeders.includes(num) && maxCup !== null && (ex.cup || 0) < maxCup;
            const usdRoom = usdExceeders.includes(num) && maxUsd !== null && (ex.usd || 0) < maxUsd;
            return !(cupRoom || usdRoom);
        };
        const confirmable = allNums.length > 0 && allNums.some(n => !alreadyMaxed(n));
        return {
            ok: false,
            error: `❌ ${label} ${joinListWithY(allNums)} ${verb} el monto máximo de apuesta permitido de ${maxParts.join(' y ')}.`,
            confirmable,
            exceedData: {
                cupExceeders,
                usdExceeders,
                maxCup: maxCup !== null && maxCup !== undefined ? parseFloat(maxCup) : null,
                maxUsd: maxUsd !== null && maxUsd !== undefined ? parseFloat(maxUsd) : null,
                existingTotals
            }
        };
    }
    return { ok: true };
}

// --- Comparación de dos jugadas por número y moneda ---
// Espejo de betNumOf/betCupOf/betUsdOf/betTotalsByNum/betTotalsEqual del cliente
// (app.html). Sirve para detectar que una edición guardada es SEMÁNTICAMENTE igual
// a la que ya estaba en la base de datos: se comparan los totales por número, no
// el texto ni el orden de los items, para que un simple reformateo ("5x50x2" vs
// "5x100") no se reporte como un cambio.
function betNumOf(item, betType) {
    return betType === 'parle' ? (normalizeParleValue(item.numero) || item.numero) : item.numero;
}
function betCupOf(item) {
    return item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
}
function betUsdOf(item) {
    return item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
}
function betTotalsByNum(items, betType) {
    const totals = {};
    if (!Array.isArray(items)) return totals;
    for (const it of items) {
        if (!it) continue;
        const num = betNumOf(it, betType);
        if (!totals[num]) totals[num] = { cup: 0, usd: 0 };
        totals[num].cup += betCupOf(it) || 0;
        totals[num].usd += betUsdOf(it) || 0;
    }
    return totals;
}
function betTotalsEqual(a, b) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
        const ca = Math.round((a[k]?.cup || 0) * 100);
        const ua = Math.round((a[k]?.usd || 0) * 100);
        const cb = Math.round((b[k]?.cup || 0) * 100);
        const ub = Math.round((b[k]?.usd || 0) * 100);
        if (ca !== cb || ua !== ub) return false;
    }
    return true;
}

// Números de la jugada que excedieron el máximo y por lo tanto van a recortarse
// u omitirse. Se cruza exceedData con los items reales porque exceedData puede
// traer números de otras apuestas. Espejo de bot.js; lo usan los avisos de
// recorte/omisión para saber si van en singular o en plural.
function exceededNumsInItems(items, betType, exceedData) {
    if (!exceedData) return [];
    const exceeded = new Set([
        ...(exceedData.cupExceeders || []),
        ...(exceedData.usdExceeders || [])
    ].map(String));
    if (exceeded.size === 0) return [];
    const seen = new Set();
    for (const item of items || []) {
        const key = String(betNumOf(item, betType));
        if (exceeded.has(key)) seen.add(key);
    }
    return [...seen];
}

// Recorta los montos de los números excedidos hasta el máximo permitido, teniendo
// en cuenta apuestas previas (existingTotals). El monto admisible por número
// (máximo − base) se reparte de forma EQUITATIVA entre las repeticiones de la
// jugada actual, sin que ninguna repetición exceda su monto original.
// Devuelve los items y totales nuevos.
function clampItemsToMax(items, betType, exceedData) {
    if (!exceedData) return { items, totalCUP: 0, totalUSD: 0 };
    const maxCup = exceedData.maxCup;
    const maxUsd = exceedData.maxUsd;
    const existingTotals = exceedData.existingTotals || {};

    const numOf = (item) => betType === 'parle'
        ? (normalizeParleValue(item.numero) || item.numero)
        : item.numero;
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);

    // Reparte `allowed` (en unidades) de forma equitativa entre `amounts`,
    // respetando cada monto original y sin dejar centavos sin asignar.
    function distributeEven(amounts, allowed) {
        const orig = amounts.map(a => Math.round((parseFloat(a) || 0) * 100));
        let remaining = Math.round((parseFloat(allowed) || 0) * 100);
        const result = orig.map(() => 0);
        let active = orig.map((_, i) => i);
        while (active.length > 0 && remaining > 0) {
            const share = Math.floor(remaining / active.length);
            if (share <= 0) {
                // Centavos sobrantes: asignarlos a las últimas repeticiones
                for (let k = active.length - 1; k >= 0; k--) {
                    const i = active[k];
                    if (remaining <= 0) break;
                    if (result[i] < orig[i]) { result[i] += 1; remaining -= 1; }
                }
                break;
            }
            const next = [];
            for (const i of active) {
                const give = Math.min(orig[i] - result[i], share);
                if (give > 0) {
                    result[i] += give;
                    remaining -= give;
                }
                if (result[i] < orig[i]) next.push(i);
            }
            active = next;
        }
        return result.map(c => c / 100);
    }

    const groups = new Map();
    for (const item of items) {
        const num = numOf(item);
        if (!groups.has(num)) groups.set(num, { entries: [], cups: [], usds: [] });
        const g = groups.get(num);
        g.entries.push(item);
        g.cups.push(cupOf(item));
        g.usds.push(usdOf(item));
    }

    const newItems = [];
    for (const [num, g] of groups) {
        const base = existingTotals[num] || { cup: 0, usd: 0 };
        let cups = g.cups;
        let usds = g.usds;
        if (maxCup !== null) {
            const allowed = Math.max(0, Math.round((maxCup - (base.cup || 0)) * 100) / 100);
            cups = distributeEven(g.cups, allowed);
        }
        if (maxUsd !== null) {
            const allowed = Math.max(0, Math.round((maxUsd - (base.usd || 0)) * 100) / 100);
            usds = distributeEven(g.usds, allowed);
        }
        for (let i = 0; i < g.entries.length; i++) {
            const it = g.entries[i];
            const newItem = { ...it, cup: cups[i], usd: usds[i] };
            newItems.push(newItem);
        }
    }
    // Descartar ítems que quedaron en cero (p.ej. números ya al máximo recortados a 0)
    const keptItems = newItems.filter(it => (parseFloat(it.cup) || 0) > 0 || (parseFloat(it.usd) || 0) > 0);
    let totalCUP = 0, totalUSD = 0;
    for (const it of keptItems) { totalCUP += it.cup; totalUSD += it.usd; }
    return { items: keptItems, totalCUP, totalUSD };
}

// Omite las porciones (por moneda) que exceden el máximo permitido. Devuelve los
// items restantes y sus totales. Si no queda nada, totalCUP/totalUSD serán 0.
// También devuelve omittedItems (lo que se quedó fuera) para poder redactar el
// aviso en singular o plural según cuántos números se omitieron.
function omitExceededNumbers(items, betType, exceedData) {
    if (!exceedData) return { items, totalCUP: 0, totalUSD: 0, omittedItems: [] };
    const cupExceeded = new Set((exceedData.cupExceeders || []).map(String));
    const usdExceeded = new Set((exceedData.usdExceeders || []).map(String));
    const newItems = items.filter(item => {
        const num = betType === 'parle'
            ? (normalizeParleValue(item.numero) || item.numero)
            : item.numero;
        const cup = item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
        const usd = item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
        if (cup > 0 && cupExceeded.has(String(num))) return false;
        if (usd > 0 && usdExceeded.has(String(num))) return false;
        return true;
    });
    let totalCUP = 0, totalUSD = 0;
    for (const it of newItems) {
        totalCUP += it.cup !== undefined ? parseFloat(it.cup) : (it.currency === 'CUP' ? parseFloat(it.amount) : 0);
        totalUSD += it.usd !== undefined ? parseFloat(it.usd) : (it.currency === 'USD' ? parseFloat(it.amount) : 0);
    }
    const omittedItems = items.filter(item => !newItems.includes(item));
    return { items: newItems, totalCUP, totalUSD, omittedItems };
}

// Re-valida que los montos de los items no superen el límite máximo cuando se
// suman a las apuestas YA REGISTRADAS en BD para ese usuario/sesión/tipo.
// Cubre el caso inverso: bot registró directo (sin modal) y luego la web
// confirma un modal pendiente por el mismo número, lo que provocaría
// sobreapuesta.
async function checkExistingBetLimits({ items, betType, sessionId, userId, maxCup, maxUsd, excludeBetId }) {
    if (!sessionId || !userId) return { ok: true };
    if (maxCup === null && maxUsd === null) return { ok: true };

    const numOf = (item) => betType === 'parle'
        ? (typeof normalizeParleValue === 'function' ? normalizeParleValue(item.numero) : item.numero) || item.numero
        : item.numero;
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);

    const itemTotals = {};
    for (const item of items || []) {
        const num = String(numOf(item));
        if (!itemTotals[num]) itemTotals[num] = { cup: 0, usd: 0 };
        itemTotals[num].cup += cupOf(item);
        itemTotals[num].usd += usdOf(item);
    }

    let existingTotals = {};
    try {
        let query = supabase
            .from('bets')
            .select('items')
            .eq('user_id', userId)
            .eq('session_id', sessionId)
            .eq('bet_type', betType);
        if (excludeBetId) query = query.neq('id', excludeBetId);
        const { data: existingBets } = await query;
        for (const bet of (existingBets || [])) {
            for (const item of (bet.items || [])) {
                const num = String(numOf(item));
                if (!existingTotals[num]) existingTotals[num] = { cup: 0, usd: 0 };
                existingTotals[num].cup += cupOf(item);
                existingTotals[num].usd += usdOf(item);
            }
        }
    } catch (e) {
        console.error('Error consultando apuestas existentes para validar límites:', e);
        return { ok: true };
    }

    const exceeders = [];
    for (const [num, totals] of Object.entries(itemTotals)) {
        const ex = existingTotals[num] || { cup: 0, usd: 0 };
        const cupOver = maxCup !== null && totals.cup > 0 && totals.cup + (ex.cup || 0) > parseFloat(maxCup);
        const usdOver = maxUsd !== null && totals.usd > 0 && totals.usd + (ex.usd || 0) > parseFloat(maxUsd);
        if (cupOver || usdOver) exceeders.push(num);
    }

    if (exceeders.length > 0) {
        return { ok: false, exceeders, maxCup, maxUsd };
    }
    return { ok: true };
}

// Devuelve una línea de "Monto admisible" por cada número excedido que aún se
// pueda jugar (excluye los que ya están al máximo por jugadas anteriores).
// El monto mostrado es el admisible por repetición dentro de la jugada actual:
// (máximo - monto ya apostado) / repeticiones en esta jugada, por moneda.
function admissibleLinesForNumbers(items, betType, exceedData) {
    if (!exceedData) return [];
    const maxCup = exceedData.maxCup;
    const maxUsd = exceedData.maxUsd;
    const existingTotals = exceedData.existingTotals || {};
    const cupExceeded = new Set((exceedData.cupExceeders || []).map(String));
    const usdExceeded = new Set((exceedData.usdExceeders || []).map(String));

    const numOf = (item) => betType === 'parle'
        ? (normalizeParleValue(item.numero) || item.numero)
        : item.numero;
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);

    const repCup = {};
    const repUsd = {};
    for (const item of items) {
        const num = numOf(item);
        if (cupOf(item) > 0) repCup[num] = (repCup[num] || 0) + 1;
        if (usdOf(item) > 0) repUsd[num] = (repUsd[num] || 0) + 1;
    }

    const allNums = [...new Set([...(exceedData.cupExceeders || []), ...(exceedData.usdExceeders || [])])].sort((a, b) => {
        const na = parseInt(a, 10);
        const nb = parseInt(b, 10);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return String(a).localeCompare(String(b));
    });

    const alreadyMaxed = (num) => {
        const ex = existingTotals[num] || { cup: 0, usd: 0 };
        const cupRoom = cupExceeded.has(String(num)) && maxCup !== null && (ex.cup || 0) < maxCup;
        const usdRoom = usdExceeded.has(String(num)) && maxUsd !== null && (ex.usd || 0) < maxUsd;
        return !(cupRoom || usdRoom);
    };

    const typeLabel = (betType === 'fijo' || betType === 'corridos') ? 'número' : formatBetTypeLabel(betType).toLowerCase();
    const article = (betType === 'centena' ? 'La' : 'El').toLowerCase();

    const lines = [];
    for (const num of allNums) {
        if (alreadyMaxed(num)) continue;
        const base = existingTotals[num] || { cup: 0, usd: 0 };
        const parts = [];
        if (cupExceeded.has(String(num)) && maxCup !== null && (base.cup || 0) < maxCup) {
            const reps = repCup[num] || 0;
            const perRep = reps > 0 ? Math.max(0, Math.round((maxCup - (base.cup || 0)) / reps * 100) / 100) : 0;
            parts.push(`${perRep.toFixed(2)} CUP`);
        }
        if (usdExceeded.has(String(num)) && maxUsd !== null && (base.usd || 0) < maxUsd) {
            const reps = repUsd[num] || 0;
            const perRep = reps > 0 ? Math.max(0, Math.round((maxUsd - (base.usd || 0)) / reps * 100) / 100) : 0;
            parts.push(`${perRep.toFixed(2)} USD`);
        }
        if (parts.length > 0) lines.push(`⚠️ Monto admisible para ${article} ${typeLabel} ${num}: ${parts.join(' y ')}.`);
    }
    return lines;
}

// Estado admisible que muestra el modal clásico de recorte/omisión: items ya
// recortados, totales por moneda y las líneas "⚠️ Monto admisible...". Se usa
// tanto para responder el modal como para comprobar, al confirmar, que el
// usuario aceptó exactamente el monto que se le mostró.
function admissibleStateFor(items, betType, exceedData) {
    const clamped = clampItemsToMax(items, betType, exceedData);
    return {
        clamped,
        cup: clamped.totalCUP,
        usd: clamped.totalUSD,
        lines: admissibleLinesForNumbers(items, betType, exceedData)
    };
}

// ¿El cliente confirma exactamente el estado admisible que se le mostró?
// El cliente manda `expectedAdmissibleLines` (y opcionalmente los totales) con
// lo que vio en el modal. Si la BD cambió mientras estaba abierto —por ejemplo
// el bot apostó más al mismo número— el recorte fresco ya no coincide y hay que
// volver a preguntar en vez de registrar un importe distinto al confirmado.
// Un cliente antiguo (sin estos campos) mantiene el comportamiento de siempre.
function clientAdmissibleMatches(body, fresh) {
    const hasExpected = body.expectedAdmissibleLines !== undefined
        || body.expectedAdmissibleCup !== undefined
        || body.expectedAdmissibleUsd !== undefined;
    if (!hasExpected) return true;
    if (Array.isArray(body.expectedAdmissibleLines)
        && JSON.stringify(body.expectedAdmissibleLines) !== JSON.stringify(fresh.lines)) return false;
    if (typeof body.expectedAdmissibleCup === 'number'
        && Math.abs(body.expectedAdmissibleCup - fresh.cup) >= 0.005) return false;
    if (typeof body.expectedAdmissibleUsd === 'number'
        && Math.abs(body.expectedAdmissibleUsd - fresh.usd) >= 0.005) return false;
    return true;
}

// Respuesta del modal clásico con el estado admisible fresco. Se usa tanto para
// abrirlo la primera vez como para reabrirlo cuando el monto cambió.
function limitExceedConfirmablePayload(freshLimitCheck, fresh) {
    return {
        error: freshLimitCheck.error,
        code: 'LIMIT_EXCEED_CONFIRMABLE',
        exceedData: {
            ...freshLimitCheck.exceedData,
            admissibleCup: fresh.cup,
            admissibleUsd: fresh.usd,
            admissibleLines: fresh.lines
        }
    };
}

// Números excedidos que NO admiten más monto porque el tope ya se consumió
// entero: máximo − (otras jugadas + esta apuesta en edición) = 0. Para esos el
// recorte no deja hueco, así que en una edición hay que preguntarle al usuario
// y, al continuar, descartar el número y aplicar el resto de los cambios.
// A diferencia de `alreadyMaxed` (que juzga el número entero), aquí el desglose es
// POR MONEDA: un número puede estar al tope en CUP y aún tener hueco en USD, y en
// ese caso solo se descarta su porción en CUP.
// Devuelve { cup: [...], usd: [...] } con los números sin cupo libre por moneda.
// `currentTotals` son los montos que la apuesta EN EDICIÓN ya tiene por número.
// La apuesta editada queda fuera de `existingTotals`, así que sin sumarla un
// número puede parecer que tiene hueco cuando en realidad ya está al tope
// contando esa misma jugada (p. ej. esta apuesta 100 CUP + otras 350 CUP = 450
// CUP, y el usuario intenta subirla a 300 CUP). Para una apuesta nueva se pasa
// `null` y el resultado es el de "solo otras jugadas", que es el comportamiento
// de siempre para ese flujo.
function maxedExceeders(exceedData, currentTotals = {}) {
    const empty = { cup: [], usd: [] };
    if (!exceedData) return empty;
    const maxCup = exceedData.maxCup;
    const maxUsd = exceedData.maxUsd;
    const existingTotals = exceedData.existingTotals || {};
    const ownTotals = currentTotals || {};
    const cupExceeders = exceedData.cupExceeders || [];
    const usdExceeders = exceedData.usdExceeders || [];

    const cup = [];
    const usd = [];
    const allNums = [...new Set([...cupExceeders, ...usdExceeders])];
    for (const num of allNums) {
        const base = existingTotals[num] || { cup: 0, usd: 0 };
        const own = ownTotals[num] || { cup: 0, usd: 0 };
        const baseCup = (base.cup || 0) + (own.cup || 0);
        const baseUsd = (base.usd || 0) + (own.usd || 0);
        if (maxCup !== null && maxCup !== undefined && cupExceeders.some(n => String(n) === String(num)) && baseCup >= parseFloat(maxCup)) {
            cup.push(num);
        }
        if (maxUsd !== null && maxUsd !== undefined && usdExceeders.some(n => String(n) === String(num)) && baseUsd >= parseFloat(maxUsd)) {
            usd.push(num);
        }
    }
    return { cup, usd };
}

// Frases del aviso de números ya apostados a su máximo, una por moneda
// (CUP primero, luego USD) y SIN emoji inicial, para poder reutilizarlas tanto
// en el aviso preguntable (⚠️) como en el error que no pregunta (❌).
function maxedSentences(betType, maxed, exceedData) {
    const sentences = [];
    // El sustantivo sale de `formatBetTypeLabel` para que este aviso use siempre
    // el mismo término que los de límites y de monto admisible: "número" SOLO
    // para fijo y corridos, "centena" para centena y "parlet" para parlete.
    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : formatBetTypeLabel(betType).toLowerCase();
    const nounPlural = typeNoun === 'número' ? 'números' : typeNoun === 'centena' ? 'centenas' : `${typeNoun}s`;

    const sortNums = (nums) => [...nums].sort((a, b) => {
        const na = parseInt(a, 10);
        const nb = parseInt(b, 10);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return String(a).localeCompare(String(b));
    });

    const sentenceFor = (nums, max, currency) => {
        const list = sortNums(nums);
        if (list.length === 0) return null;
        const isPlural = list.length > 1;
        const subject = isPlural
            ? `${typeNoun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${joinListWithY(list)}`
            : `${typeNoun === 'centena' ? 'La' : 'El'} ${typeNoun} ${list[0]}`;
        const verb = isPlural ? 'fueron' : 'fue';
        const participle = isPlural
            ? `${typeNoun === 'centena' ? 'apostadas' : 'apostados'}`
            : `${typeNoun === 'centena' ? 'apostada' : 'apostado'}`;
        return `${subject} ya ${verb} ${participle} a su máximo permitido de ${parseFloat(max).toFixed(2)} ${currency}.`;
    };

    if (exceedData?.maxCup !== null && exceedData?.maxCup !== undefined) {
        const s = sentenceFor(maxed.cup, exceedData.maxCup, 'CUP');
        if (s) sentences.push(s);
    }
    if (exceedData?.maxUsd !== null && exceedData?.maxUsd !== undefined) {
        const s = sentenceFor(maxed.usd, exceedData.maxUsd, 'USD');
        if (s) sentences.push(s);
    }
    return sentences;
}

// Texto del aviso cuando hay números ya apostados a su máximo, tanto al editar
// como al registrar una apuesta nueva. Una frase por moneda (CUP primero, luego
// USD) y la pregunta una sola vez. La pregunta nombra el flujo —"edición" al
// editar, "apuesta" al registrar— para que una apuesta nueva no hable de
// editar algo que el usuario está creando ahora.
function maxedNoticeText(betType, maxed, exceedData, { esEdicion = true } = {}) {
    const sentences = maxedSentences(betType, maxed, exceedData);
    if (sentences.length === 0) return null;
    const pregunta = esEdicion
        ? '¿Deseas continuar con la edición?'
        : '¿Deseas continuar con la apuesta?';
    return `${sentences.map(s => `⚠️ ${s}`).join(' ')}\n\n${pregunta}`;
}

// Aviso que NO pregunta: se usa cuando la edición no tiene nada que aplicar
// porque lo único que se intentó fue apostar más a números ya al máximo. El
// emoji va una sola vez, al principio, aunque haya frase de CUP y de USD.
function maxedNoticeBlock(betType, maxed, exceedData) {
    const sentences = maxedSentences(betType, maxed, exceedData);
    if (sentences.length === 0) return '❌ No se pudo aplicar la edición.';
    return `❌ ${sentences.join(' ')}`;
}

// Aviso ❌ de "ya apostado a su máximo" a partir de un `exceedData` FRESCO
// (recién leído de BD). Devuelve null si ningún número quedó realmente en su
// tope —p. ej. solo excede pero aún tiene cupo—, para que el llamador use el
// mensaje genérico. Espejo del helper de bot.js.
function maxedBlockFromExceedData(betType, exceedData) {
    if (!exceedData) return null;
    const maxed = maxedExceeders(exceedData, null);
    if (maxed.cup.length === 0 && maxed.usd.length === 0) return null;
    return maxedNoticeBlock(betType, maxed, exceedData);
}

// ========== HELPER: Mensaje específico para resolución cruzada Bot → Web ==========
// Construye "❌ El/La [tipo] XX ya fue/fueron apostado/a a su máximo permitido de X.XX [CUP/USD]."
// usando los números que intersectan entre la apuesta de la web y el canon resuelto por el bot.
function buildCrossResolvedMessageBotWeb(items, betType, exceedData, botCanonSet) {
    if (!items || !exceedData || !botCanonSet || botCanonSet.size === 0) {
        return '❌ Esta apuesta ya fue completada desde el Bot.';
    }

    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : formatBetTypeLabel(betType).toLowerCase();
    const nounPlural = typeNoun === 'número' ? 'números' : typeNoun === 'centena' ? 'centenas' : `${typeNoun}s`;

    const canonOf = (item) => betType === 'parle' ? (normalizeParleValue(item.numero) || item.numero) : item.numero;

    const cupNums = new Set();
    const usdNums = new Set();
    for (const item of items) {
        const canon = String(canonOf(item));
        if (!botCanonSet.has(canon)) continue;
        const itemCup = item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
        const itemUsd = item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
        if (itemCup > 0) cupNums.add(canon);
        if (itemUsd > 0) usdNums.add(canon);
    }

    const sortNums = (nums) => [...nums].sort((a, b) => {
        const na = parseInt(a, 10), nb = parseInt(b, 10);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return String(a).localeCompare(String(b));
    });

    const sentenceFor = (nums, max, currency) => {
        const list = sortNums(nums);
        if (list.length === 0) return null;
        const isPlural = list.length > 1;
        const subject = isPlural
            ? `${typeNoun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${joinListWithY(list)}`
            : `${typeNoun === 'centena' ? 'La' : 'El'} ${typeNoun} ${list[0]}`;
        const verb = isPlural ? 'fueron' : 'fue';
        const participle = isPlural
            ? `${typeNoun === 'centena' ? 'apostadas' : 'apostados'}`
            : `${typeNoun === 'centena' ? 'apostada' : 'apostado'}`;
        return `${subject} ya ${verb} ${participle} a su máximo permitido de ${parseFloat(max).toFixed(2)} ${currency}.`;
    };

    const sentences = [];
    if (exceedData.maxCup !== null && exceedData.maxCup !== undefined && cupNums.size > 0) {
        const s = sentenceFor(cupNums, exceedData.maxCup, 'CUP');
        if (s) sentences.push(s);
    }
    if (exceedData.maxUsd !== null && exceedData.maxUsd !== undefined && usdNums.size > 0) {
        const s = sentenceFor(usdNums, exceedData.maxUsd, 'USD');
        if (s) sentences.push(s);
    }

    return sentences.length > 0 ? `❌ ${sentences.join(' ')}` : '❌ Esta apuesta ya fue completada desde el Bot.';
}

// ========== FUNCIONES DE PARSEO DE APUESTAS ==========
// Devuelve {items, ok}. ok=false si algún token de la línea no corresponde al
// tipo de apuesta seleccionado (no se descarta en silencio).
function parseBetLine(line, betType) {
    line = line.trim().toLowerCase();
    if (!line) return { items: [], ok: false };

    const match = line.match(/^([\d\s,xtd]+)\s*(?:con|\*)\s*([0-9.]+)\s*(usd|cup|usdt|trx|mlc)$/i);
    if (!match) return { items: [], ok: false };

    let numerosStr = match[1].trim();
    const montoStr = match[2];
    const moneda = match[3].toUpperCase();

    let numeros = [];
    // Soportar 'parle' en formato '17x32' o '17 x 32'
    if (betType === 'parle') {
        const pairs = Array.from(numerosStr.matchAll(/(\d{2})\s*x\s*(\d{2})/gi));
        if (pairs.length) {
            // Rechazar si queda contenido fuera de los pares detectados
            // (aplica también con un solo par: '17x32 45' se rechaza)
            const reconstructed = pairs.map(p => `${p[1]}x${p[2]}`).join('');
            if (reconstructed !== numerosStr.replace(/[\s,]/g, '')) {
                return { items: [], ok: false };
            }
            numeros = pairs.map(p => `${p[1]}x${p[2]}`);
        } else {
            numeros = numerosStr.split(/[\s,]+/).filter(n => n.length > 0);
        }
    } else {
        numeros = numerosStr.split(/[\s,]+/).filter(n => n.length > 0);
    }
    const montoBase = parseFloat(montoStr);
    if (isNaN(montoBase) || montoBase <= 0) return { items: [], ok: false };

    const resultados = [];

    for (let numero of numeros) {
        const expanded = expandDTNumbers(numero, betType);
        if (expanded.length > 0) {
            for (const expandedNumber of expanded) {
                resultados.push({
                    numero: expandedNumber,
                    currency: moneda,
                    amount: montoBase
                });
            }
            continue;
        }

        let formatoValido = false;
        if (betType === 'fijo' || betType === 'corridos') {
            formatoValido = /^\d{2}$/.test(numero);
        } else if (betType === 'centena') {
            formatoValido = /^\d{3}$/.test(numero);
        } else if (betType === 'parle') {
            formatoValido = /^\d{2}x\d{2}$/.test(numero);
        }
        if (!formatoValido) {
            return { items: [], ok: false };
        }

        resultados.push({
            numero,
            currency: moneda,
            amount: montoBase
        });
    }

    return { items: resultados, ok: true };
}

// ok=true solo si TODAS las líneas son válidas y hay al menos 1 item.
// Si ok=false, igual devuelve los items parciales parseados.
function parseBetMessage(text, betType) {
    const lines = text.split('\n').map(l => l.trim()).filter(l => l);
    const items = [];
    let totalCUP = 0, totalUSD = 0;
    let todasLasLineasOk = true;

    for (const line of lines) {
        const parsedLine = parseBetLine(line, betType);
        if (!parsedLine.ok) {
            todasLasLineasOk = false;
            continue;
        }
        for (const item of parsedLine.items) {
            items.push(item);
            if (item.currency === 'CUP') totalCUP += item.amount;
            else if (item.currency === 'USD') totalUSD += item.amount;
        }
    }

    return {
        items,
        totalCUP,
        totalUSD,
        ok: todasLasLineasOk && items.length > 0
    };
}

// Convierte los items finales de una jugada (tras omitir/recortar números) de
// vuelta a texto jugada, para que el raw_text almacenado refleje exactamente lo
// jugado. Agrupa por moneda y monto: "90 91 92 con 900 cup". Acepta items en
// forma {currency, amount} o {cup, usd}.
function serializeItemsToText(items, betType) {
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
    const fmtAmount = (v) => {
        const x = Math.round(v * 100) / 100;
        return Number.isInteger(x) ? String(x) : x.toFixed(2);
    };

    const lines = [];
    const cupItems = items.filter(it => cupOf(it) > 0);
    const usdItems = items.filter(it => usdOf(it) > 0);
    if (cupItems.length > 0) {
        const byAmount = {};
        for (const it of cupItems) {
            const a = Math.round(cupOf(it) * 100) / 100;
            if (!byAmount[a]) byAmount[a] = [];
            byAmount[a].push(String(it.numero));
        }
        for (const a of Object.keys(byAmount).sort((x, y) => parseFloat(x) - parseFloat(y))) {
            lines.push(`${byAmount[a].join(' ')} con ${fmtAmount(parseFloat(a))} CUP`);
        }
    }
    if (usdItems.length > 0) {
        const byAmount = {};
        for (const it of usdItems) {
            const a = Math.round(usdOf(it) * 100) / 100;
            if (!byAmount[a]) byAmount[a] = [];
            byAmount[a].push(String(it.numero));
        }
        for (const a of Object.keys(byAmount).sort((x, y) => parseFloat(x) - parseFloat(y))) {
            lines.push(`${byAmount[a].join(' ')} con ${fmtAmount(parseFloat(a))} USD`);
        }
    }
    return lines.join('\n');
}

function getEndTimeFromSlot(lottery, timeSlot) {
    const region = regionMap[lottery];
    if (!region) return null;
    const schedules = {
        florida: {
            slots: [
                { name: '🌅 Mañana', end: 13.25 },
                { name: '🌙 Noche', end: 21.25 }
            ]
        },
        georgia: {
            slots: [
                { name: '🌅 Mañana', end: 12.25 },
                { name: '☀️ Tarde', end: 18.75 },
                { name: '🌙 Noche', end: 23.25 }
            ]
        },
        newyork: {
            slots: [
                { name: '🌅 Mañana', end: 14.25 },
                { name: '🌙 Noche', end: 22.25 }
            ]
        }
    };
    const regionSched = schedules[region.key];
    if (!regionSched) return null;
    const slot = regionSched.slots.find(s => s.name === timeSlot);
    if (!slot) return null;
    const now = moment.tz(TIMEZONE);
    let hour = Math.floor(slot.end);
    let minute = (slot.end % 1) * 60;
    const endTime = now.clone().hour(hour).minute(minute).second(0).millisecond(0);
    if (now.isSameOrAfter(endTime)) {
        return null;
    }
    return endTime.toDate();
}

async function recordBotBlock(telegramId) {
    try {
        await supabase
            .from('users')
            .update({ blocked_at: new Date().toISOString() })
            .eq('telegram_id', telegramId)
            .is('blocked_at', null);
    } catch (e) {
        console.warn(`[RecordBotBlock] Error registrando bloqueo de ${telegramId}:`, e?.message);
    }
}

async function broadcastToAllUsers(message, parseMode = 'HTML', protectContent = false) {
    const { data: users } = await supabase
        .from('users')
        .select('telegram_id');

    const deliveryErrorsToIgnore = [
        'chat not found',
        'bot was blocked by the user',
        'user is deactivated',
        'forbidden: bot was blocked by the user'
    ];

    let sentCount = 0;
    let inactiveCount = 0;
    let failedCount = 0;

    for (const u of users || []) {
        try {
            await bot.telegram.sendMessage(u.telegram_id, message, { parse_mode: parseMode, protect_content: protectContent });
            sentCount += 1;
            await new Promise(resolve => setTimeout(resolve, 30));
        } catch (e) {
            const errorMessage = (e?.message || '').toLowerCase();
            const isInactiveUser = deliveryErrorsToIgnore.some(fragment => errorMessage.includes(fragment));

            if (errorMessage.includes('blocked by the user')) {
                await recordBotBlock(u.telegram_id);
            }

            if (isInactiveUser) {
                inactiveCount += 1;
                continue;
            }

            failedCount += 1;
            console.warn(`Error enviando broadcast a ${u.telegram_id}:`, e.message);
        }
    }

    console.log(`[Broadcast] Enviado: ${sentCount} · Inactivos: ${inactiveCount} · Fallidos: ${failedCount}`);
}

// ========== MIDDLEWARE DE ADMIN ==========
async function requireAdmin(req, res, next) {
    let userId = req.verifiedTelegramId || req.body.userId || req.query.userId || req.headers['x-telegram-id'];
    if (!userId) {
        return res.status(403).json({ error: 'No autorizado: falta userId' });
    }
    if (!isAdmin(userId)) {
        return res.status(403).json({ error: 'No autorizado: no eres admin' });
    }
    next();
}

// ========== SINCRONIZACIÓN DEL PERFIL (@/NOMBRE) DESDE TELEGRAM ==========
// El initData que trae la Mini App se congela al cargar la página: si el usuario
// se cambia el @ con la web abierta, en las peticiones siguientes ya no llega nada
// nuevo hasta que se recargue. Para que el cambio sí se refleje cuando interactúa
// con la web, se consulta el estado REAL en Telegram (getChat) y se guarda lo que
// diga. Throttles:
//  - por usuario: PROFILE_SYNC_MIN_MS (la web hace polling de saldo cada 5s, así
//    que sin esto sería un getChat por request).
//  - global: PROFILE_SYNC_MIN_GLOBAL_MS (evita ráfagas, p. ej. al abrir la webapp
//    todos a la vez tras un broadcast).
// Es "fire and forget": no bloquea ni retrasa la petición que lo dispara.
const profileSyncedAt = new Map(); // telegram_id -> timestamp del último getChat
const PROFILE_SYNC_MIN_MS = 60 * 1000;       // 1 min por usuario
const PROFILE_SYNC_MIN_GLOBAL_MS = 250;      // ~4 getChat/s como máximo
let lastProfileSyncGlobal = 0;

async function syncProfileFromTelegram(telegramId) {
    const id = parseInt(telegramId);
    if (!id) return;
    const now = Date.now();
    if (now - (profileSyncedAt.get(id) || 0) < PROFILE_SYNC_MIN_MS) return;
    if (now - lastProfileSyncGlobal < PROFILE_SYNC_MIN_GLOBAL_MS) return;
    lastProfileSyncGlobal = now;
    profileSyncedAt.set(id, now);
    if (profileSyncedAt.size > 5000) profileSyncedAt.clear();
    try {
        const { data } = await axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getChat`, {
            params: { chat_id: id }
        });
        const chat = data && data.result;
        // Solo chats privados: ahí es donde aplican el @ y el nombre.
        if (!chat || chat.type !== 'private') return;
        const freshUsername = (typeof chat.username === 'string' && chat.username.trim() !== '')
            ? chat.username.trim()
            : null;
        const freshName = (typeof chat.first_name === 'string' && chat.first_name.trim() !== '')
            ? chat.first_name.trim()
            : null;
        const { data: row } = await supabase
            .from('users')
            .select('username, first_name')
            .eq('telegram_id', id)
            .maybeSingle();
        if (!row) return;
        const updates = {};
        if ((row.username || null) !== freshUsername) updates.username = freshUsername;
        if (freshName && row.first_name !== freshName) updates.first_name = freshName;
        if (Object.keys(updates).length === 0) return;
        await supabase.from('users').update(updates).eq('telegram_id', id);
    } catch (e) {
        // Bot bloqueado, chat inexistente o error de red: se deja la BD como está.
    }
}

// ========== MIDDLEWARE DE SEGURIDAD: verifica initData en cada petición ==========
app.use(async (req, res, next) => {
    const initData = req.headers['x-telegram-init-data'];
    if (!initData) return next(); // endpoints públicos pueden seguir sin él

    const decoded = decodeURIComponent(initData);
    const verified = verifyTelegramWebAppData(decoded, BOT_TOKEN);
    if (!verified) {
        return res.status(401).json({ error: 'Firma de Telegram inválida' });
    }

    const params = new URLSearchParams(decoded);
    const userStr = params.get('user');
    if (userStr) {
        try {
            const tgUser = JSON.parse(userStr);
            req.verifiedTelegramId = tgUser.id;

            // Mantener el @ y el nombre al día en la BD (no bloquea la petición).
            syncProfileFromTelegram(tgUser.id).catch(() => {});

            // Usuario eliminado por un admin → bloquear toda la webapp hasta que
            // se registre de nuevo vía bot (/start). Se consulta SIEMPRE: aunque la
            // fila en `users` vuelva a existir (el bot la recrea al primer toque),
            // el registro en deleted_users permanece hasta que complete /start.
            const [{ data: deletedCheck }, { data: banCheck }] = await Promise.all([
                supabase.from('deleted_users').select('telegram_id, restored_at').eq('telegram_id', tgUser.id).maybeSingle(),
                supabase.from('users').select('is_banned').eq('telegram_id', tgUser.id).maybeSingle()
            ]);
            // Eliminación VIGENTE: existe registro y el usuario aún no ha
            // reingresado vía /start (restored_at nulo).
            if (deletedCheck && !deletedCheck.restored_at) {
                return res.status(403).json({
                    deleted: true,
                    error: 'Tu cuenta fue eliminada. Para volver, abre el bot y presiona Inicio.'
                });
            }
            if (banCheck && banCheck.is_banned) {
                return res.status(403).json({ error: 'Tu cuenta ha sido baneada.' });
            }
        } catch (e) {
            console.error('Error verificando estado del usuario en middleware initData:', e);
        }
    }
    next();
});

// ========== ENDPOINTS PÚBLICOS ==========

// --- Autenticación ---
app.post('/api/auth', async (req, res) => {
    const { initData } = req.body;
    if (!initData) return res.status(400).json({ error: 'Falta initData' });

    const verified = verifyTelegramWebAppData(initData, BOT_TOKEN);
    if (!verified) return res.status(401).json({ error: 'Firma inválida' });

    const params = new URLSearchParams(decodeURIComponent(initData));
    const userStr = params.get('user');
    if (!userStr) return res.status(400).json({ error: 'No hay datos de usuario' });

    const tgUser = JSON.parse(userStr);

    // Defensa en profundidad: un usuario eliminado por admin no puede autenticarse
    // (ni ser recreado por getOrCreateUser) hasta que se registre de nuevo vía /start.
    try {
        const { data: deletedAuthCheck } = await supabase
            .from('deleted_users')
            .select('telegram_id, restored_at')
            .eq('telegram_id', tgUser.id)
            .maybeSingle();
        // Eliminación VIGENTE: registro presente y sin reingreso (/start) aún.
        if (deletedAuthCheck && !deletedAuthCheck.restored_at) {
            return res.status(403).json({
                deleted: true,
                error: 'Tu cuenta fue eliminada. Para volver, abre el bot y presiona Inicio.'
            });
        }
    } catch (e) {
        console.error('Error verificando deleted_users en /api/auth:', e);
    }

    const user = await getOrCreateUser(tgUser.id, tgUser.first_name, tgUser.username, true);
    if (user && user.is_banned) {
        return res.status(403).json({ error: 'Tu cuenta ha sido baneada.' });
    }
    const isNewUser = !!user?.__isNewUser;
    if (user && typeof user === 'object' && '__isNewUser' in user) {
        delete user.__isNewUser;
    }
    const rates = await getExchangeRates();

    const botInfo = await axios.get(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`)
        .then(r => r.data.result)
        .catch(() => ({ username: 'bot', first_name: 'Bot' }));

    res.json({
        user,
        isNewUser,
        isAdmin: isAdmin(tgUser.id),
        roles: await getUserRoles(tgUser.id),
        exchangeRate: rates.rate,
        exchangeRateMLC: rates.rate_mlc,
        exchangeRateUSDT: rates.rate_usdt,
        exchangeRateTRX: rates.rate_trx,
        botUsername: botInfo.username,
        botDisplayName: botInfo.first_name || botInfo.username || '4pu3$t4$ Qva®',
        bonusCupDefault: await getBonusCupDefault()
    });
});

// --- Obtener mínimos de transferencia (público) ---
app.get('/api/transfer-mins', async (req, res) => {
    const minCup = await getTransferMinCUP();
    const minUsd = await getTransferMinUSD();
    res.json({ min_cup: minCup, min_usd: minUsd });
});

app.get('/api/withdraw-hours', async (req, res) => {
    const start = await getWithdrawTimeStart();
    const end = await getWithdrawTimeEnd();
    res.json({ start, end });
});

// --- Tasa de comisión de referidos (pública, para mostrar en la web) ---
app.get('/api/referral-rate', async (req, res) => {
    const rate = await getReferralCommissionRate();
    res.json({ rate });
});

// --- Métodos de depósito ---
app.get('/api/deposit-methods', async (req, res) => {
    const { data } = await supabase.from('deposit_methods').select('*').order('name');
    // Forzar min_amount y max_amount a número si existen
    const fixed = (data || []).map(m => ({
        ...m,
        min_amount: m.min_amount !== null && m.min_amount !== undefined ? Number(m.min_amount) : null,
        max_amount: m.max_amount !== null && m.max_amount !== undefined ? Number(m.max_amount) : null
    }));
    res.json(fixed);
});
app.get('/api/deposit-methods/:id', async (req, res) => {
    const { data } = await supabase.from('deposit_methods').select('*').eq('id', req.params.id).single();
    res.json(data);
});

// --- Métodos de retiro ---
app.get('/api/withdraw-methods', async (req, res) => {
    const { data } = await supabase.from('withdraw_methods').select('*').order('name');
    res.json(data || []);
});
app.get('/api/withdraw-methods/:id', async (req, res) => {
    const { data } = await supabase.from('withdraw_methods').select('*').eq('id', req.params.id).single();
    res.json(data);
});

// --- Precios de jugadas ---
app.get('/api/play-prices', async (req, res) => {
    const { data } = await supabase.from('play_prices').select('*');
    res.json(data || []);
});

// --- Tasas de cambio ---
app.get('/api/exchange-rates', async (req, res) => {
    const rates = await getExchangeRates();
    res.json(rates);
});

// --- Balance del usuario ---
app.get('/api/user/balance', async (req, res) => {
    const telegram_id = parseInt(req.query.telegram_id);
    if (!telegram_id) return res.status(400).json({ error: 'telegram_id es requerido' });
    const { data, error } = await supabase
        .from('users')
        .select('cup, usd, bonus_cup')
        .eq('telegram_id', telegram_id)
        .maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    // Sin fila = usuario eliminado por admin mientras tenía la web abierta
    if (!data) return res.status(404).json({ deleted: true });
    res.json({ cup: data.cup, usd: data.usd, bonus_cup: data.bonus_cup });
});

// --- Mínimo depósito ---
app.get('/api/config/min-deposit', async (req, res) => {
    const usd = await getMinDepositUSD();
    const cup = await getMinDepositCUP();
    res.json({ usd, cup });
});

// --- Mínimo retiro ---
app.get('/api/config/min-withdraw', async (req, res) => {
    const value = await getMinWithdrawUSD();
    res.json({ value });
});

// --- Números ganadores ---
app.get('/api/winning-numbers', async (req, res) => {
    const { data } = await supabase
        .from('winning_numbers')
        .select('*')
        .order('published_at', { ascending: false })
        .limit(10);
    const formatted = (data || []).map(w => ({
        ...w,
        formatted_number: w.numbers[0].replace(/(\d{3})(\d{4})/, '$1 $2')
    }));
    res.json(formatted);
});

// --- Sesión activa ---
app.get('/api/lottery-sessions/active', async (req, res) => {
    const { lottery, date: dateParam, time_slot } = req.query;
    if (!lottery) {
        return res.status(400).json({ error: 'Falta parámetro lottery' });
    }
    // Usar la fecha del servidor (zona horaria configurada) si el cliente no proporciona una
    const date = dateParam || moment.tz(TIMEZONE).format('YYYY-MM-DD');

    // Si se proporciona time_slot, buscar sesión abierta específica
    if (time_slot) {
        const { data } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('lottery', lottery)
            .eq('date', date)
            .eq('time_slot', time_slot)
            .eq('status', 'open')
            .maybeSingle();
        return res.json(data);
    }

    // Si no se proporciona time_slot, devolver cualquier sesión abierta para la lotería en la fecha
    const { data: anyOpen } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('lottery', lottery)
        .eq('date', date)
        .eq('status', 'open')
        .limit(1)
        .maybeSingle();
    return res.json(anyOpen);
});

// --- Obtener sesión por ID ---
app.get('/api/lottery-sessions/:id', async (req, res) => {
    const { id } = req.params;
    const { data } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', id)
        .single();
    res.json(data);
});

// --- Solicitud de depósito ---
app.post('/api/deposit-requests', upload.single('screenshot'), async (req, res) => {
    const { methodId, amount, currency } = req.body;
    const userId = req.verifiedTelegramId || req.body.userId;
    const file = req.file;
    if (!methodId || !userId || !file || !amount || !currency) {
        return res.status(400).json({ error: 'Faltan datos' });
    }

    const user = await getOrCreateUser(parseInt(userId));
    const { data: method } = await supabase
        .from('deposit_methods')
        .select('*')
        .eq('id', methodId)
        .single();

    if (!method) {
        return res.status(400).json({ error: 'Método no encontrado' });
    }

    if (String(method.currency || '').toUpperCase() !== String(currency || '').toUpperCase()) {
        return res.status(400).json({ error: `La moneda del método es ${method.currency}, no coincide.` });
    }

    const parsed = parseAmountWithCurrency(amount);
    if (!parsed || parsed.currency !== String(currency || '').toUpperCase()) {
        return res.status(400).json({ error: 'Formato de monto inválido' });
    }

    if (method.min_amount !== null && parsed.amount < method.min_amount) {
        return res.status(400).json({ error: `❌ Monto mínimo: ${method.min_amount} ${currency}` });
    }
    if (method.max_amount !== null && parsed.amount > method.max_amount) {
        return res.status(400).json({ error: `❌ Monto máximo: ${method.max_amount} ${currency}` });
    }

    const fileName = `deposit_${userId}_${Date.now()}.jpg`;
    const filePath = `deposits/${fileName}`;

    const { error: uploadError } = await supabase.storage
        .from('deposit-screenshots')
        .upload(filePath, file.buffer, { contentType: 'image/jpeg' });

    if (uploadError) {
        return res.status(500).json({ error: 'Error al subir captura' });
    }

    const { data: { publicUrl } } = supabase.storage
        .from('deposit-screenshots')
        .getPublicUrl(filePath);

    const { data: request, error: insertError } = await supabase
        .from('deposit_requests')
        .insert({
            user_id: parseInt(userId),
            method_id: parseInt(methodId),
            screenshot_url: publicUrl,
            amount: parsed.amount,
            currency: currency.toUpperCase(),
            status: 'pending'
        })
        .select()
        .single();

    if (insertError) {
        return res.status(500).json({ error: 'Error al guardar solicitud' });
    }

    await ensureRolesCache();
    const notifyIds = new Set([...ADMIN_IDS.map(id => Number(id)), ...rolesCache.depositApprovers]);
    const depKey = `deposit_${request.id}`;
    const depEntries = [];
    for (const adminId of notifyIds) {
        try {
            const sentMsg = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                chat_id: adminId,
                text: `📥 <b>Nueva solicitud de DEPÓSITO</b> (WebApp)\n👤 Usuario: ${escapeHTML(user.first_name || 'Usuario')} (${userTagLink(user.username, userId)})\n🏦 Método: ${method.name} (${String(currency).toUpperCase()})\n💰 Monto: ${String(amount).replace(/[a-zA-Z]+/g, (m) => m.toUpperCase())}\n📎 <a href="${publicUrl}">Ver captura</a>\n🆔 Solicitud: ${request.id}`,
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '❌ Rechazar', callback_data: `reject_deposit_${request.id}` },
                        { text: '✅ Aprobar', callback_data: `approve_deposit_${request.id}` }
                    ]]
                }
            });
            if (sentMsg?.data?.result?.message_id) {
                depEntries.push({ chatId: adminId, messageId: sentMsg.data.result.message_id });
            }
        } catch (e) {
            console.error('Error enviando notificación de depósito:', e);
        }
    }
    if (depEntries.length > 0) pendingNotifications.set(depKey, depEntries);

    res.json({ success: true, requestId: request.id });
});

// --- Solicitud de retiro ---
app.post('/api/withdraw-requests', async (req, res) => {

    const { methodId, amount, currency, accountInfo } = req.body;
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!methodId || !amount || !currency || !userId || !accountInfo) {
        return res.status(400).json({ error: 'Faltan datos' });
    }

    if (!await isWithdrawTime()) {
        const start = await getWithdrawTimeStart();
        const end = await getWithdrawTimeEnd();
        const startStr = moment.tz(TIMEZONE).startOf('day').add(start, 'hours').format('h:mm A');
        const endStr = moment.tz(TIMEZONE).startOf('day').add(end, 'hours').format('h:mm A');
        return res.status(400).json({ error: `⏰ Los retiros están disponibles de ${startStr} a ${endStr} (hora Cuba). Por favor, intenta en ese horario.` });
    }

    const user = await getOrCreateUser(parseInt(userId));
    const { data: method } = await supabase
        .from('withdraw_methods')
        .select('*')
        .eq('id', methodId)
        .single();

    if (!method) {
        return res.status(400).json({ error: 'Método no encontrado' });
    }

    if (method.currency !== currency) {
        return res.status(400).json({ error: `La moneda del método es ${method.currency}, no coincide.` });
    }

    const idempotencyKey = req.body.idempotencyKey || req.headers['x-idempotency-key'];
    if (idempotencyKey) {
        const cached = transferIdempotencyStore.get(idempotencyKey);
        if (cached) {
            return res.json(cached.response);
        }
    }

    // Regla: USD solo se retira desde saldo USD.
    // Otras monedas sí pueden usar saldo combinado CUP + USD.
    const debitPlan = await buildRealBalanceDebitPlan(user, parseFloat(amount), currency);
    if (!debitPlan.ok) {
        return res.status(400).json({
            error: debitPlan.errorMessage || `❌ Saldo insuficiente. Disponible: ${debitPlan.totalAvailableCUP.toFixed(2)} CUP.`
        });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: 'Monto inválido' });
    }

    if (method.min_amount !== null && parsedAmount < method.min_amount) {
        return res.status(400).json({ error: `❌ Monto mínimo: ${method.min_amount} ${currency}` });
    }
    if (method.max_amount !== null && parsedAmount > method.max_amount) {
        return res.status(400).json({ error: `❌ Monto máximo: ${method.max_amount} ${currency}` });
    }

    const { data: existingPending } = await supabase
        .from('withdraw_requests')
        .select('id')
        .eq('user_id', parseInt(userId))
        .eq('status', 'pending')
        .limit(1);

    if (existingPending && existingPending.length > 0) {
        return res.status(400).json({ error: '⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.' });
    }

    // Calcular amount_usd igual que en el bot
    let amount_usd = null;
    if (currency === 'USD' || currency === 'USDT') {
        amount_usd = parseFloat(amount);
    } else if (currency === 'CUP') {
        // Obtener tasa USD
        const { data: rateData } = await supabase
            .from('exchange_rate')
            .select('rate_usd')
            .single();
        const rate = rateData?.rate_usd || 1;
        amount_usd = parseFloat(amount) / rate;
    } else if (currency === 'TRX' || currency === 'MLC') {
        const rates = await getExchangeRates();
        const rateForCurrency = currency === 'TRX' ? rates.rate_trx : rates.rate_mlc;
        amount_usd = parseFloat(amount) * rateForCurrency / rates.rate;
    }

    // Safety check: re-verificar justo antes del insert para cerrar la ventana de race condition
    const { data: safetyCheck } = await supabase
        .from('withdraw_requests')
        .select('id')
        .eq('user_id', parseInt(userId))
        .eq('status', 'pending')
        .limit(1);
    if (safetyCheck && safetyCheck.length > 0) {
        return res.status(409).json({ error: '⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.' });
    }

    const { data: request, error: insertError } = await supabase
        .from('withdraw_requests')
        .insert({
            user_id: parseInt(userId),
            method_id: parseInt(methodId),
            amount,
            currency,
            account_info: accountInfo,
            status: 'pending',
            amount_usd
        })
        .select()
        .single();

    if (insertError) {
        return res.status(500).json({ error: 'Error al crear solicitud' });
    }

    await ensureRolesCache();
    const notifyIds = new Set([...ADMIN_IDS.map(id => Number(id)), ...rolesCache.withdrawApprovers]);
    const wdKey = `withdraw_${request.id}`;
    const wdEntries = [];
    for (const adminId of notifyIds) {
        try {
            const accountEmoji = currency === 'USDT' || currency === 'TRX' ? '👝' : { CUP: '🇨🇺', USD: '💵', MLC: '🏦', USDT: '🪙', TRX: '🪙' }[currency] || '💳';
            const sentMsg = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                chat_id: adminId,
                text: `📤 <b>Nueva solicitud de RETIRO</b> (WebApp)\n👤 Usuario: ${escapeHTML(user.first_name || 'Usuario')} (${userTagLink(user.username, userId)})\n💰 Monto: ${amount} ${String(currency).toUpperCase()}\n🏦 Método: ${method.name} (${String(currency).toUpperCase()})\n${accountEmoji} ${accountInfo}\n🆔 Solicitud: ${request.id}`,
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[
                        { text: '❌ Rechazar', callback_data: `reject_withdraw_${request.id}` },
                        { text: '✅ Aprobar', callback_data: `approve_withdraw_${request.id}` }
                    ]]
                }
            });
            if (sentMsg?.data?.result?.message_id) {
                wdEntries.push({ chatId: adminId, messageId: sentMsg.data.result.message_id });
            }
        } catch (e) {}
    }
    if (wdEntries.length > 0) pendingNotifications.set(wdKey, wdEntries);

    const responseData = { success: true, requestId: request.id };
    if (idempotencyKey) {
        transferIdempotencyStore.set(idempotencyKey, { response: responseData, timestamp: Date.now() });
    }
    res.json(responseData);
});

// --- Transferencia entre usuarios ---
app.post('/api/transfer', async (req, res) => {
    const { to, amount, currency } = req.body;
    const from = req.verifiedTelegramId || req.body.from;
    const selfTransferErrorMessage = '❌ No puedes transferirte saldo a ti mismo. Elige otro usuario.\nPor favor, vuelve a iniciar la operación';
    if (!from || !to || !amount || !currency || amount <= 0) {
        return res.status(400).json({ error: 'Datos inválidos' });
    }
    if (!['CUP', 'USD'].includes(currency)) {
        return res.status(400).json({ error: 'Moneda no soportada. Usa CUP o USD' });
    }

    const parsedAmount = parseFloat(amount);

    // Idempotencia: si el cliente envía un idempotencyKey, evitar doble proceso
    const idempotencyKey = req.body.idempotencyKey || req.headers['x-idempotency-key'];
    if (idempotencyKey) {
        const cached = transferIdempotencyStore.get(idempotencyKey);
        if (cached) {
            return res.json(cached.response);
        }
    }

    // Intentar obtener el mínimo configurado por el admin
    let minByCurrency = null;
    if (currency === 'CUP') {
        minByCurrency = await getTransferMinCUP();
    } else if (currency === 'USD') {
        minByCurrency = await getTransferMinUSD();
    }

    // Si no está configurado un mínimo de transferencia explícito, usar el mínimo global de depósito
    if (minByCurrency === null) {
        if (currency === 'CUP') minByCurrency = await getMinDepositCUP();
        else if (currency === 'USD') minByCurrency = await getMinDepositUSD();
    }

    // Si después de todo no hay mínimo (o es 0), no validamos mínimo
    if (minByCurrency !== null && minByCurrency > 0 && parsedAmount < minByCurrency) {
        return res.status(400).json({ error: `❌ El monto mínimo para transferir es ${minByCurrency.toFixed(2)} ${currency}.` });
    }

    if (from === to) {
        return res.status(400).json({ error: selfTransferErrorMessage });
    }

    const userFrom = await getOrCreateUser(parseInt(from));
    if (!userFrom) return res.status(404).json({ error: 'Usuario origen no encontrado' });

    // Estado para rollback
    let debitDone = false;
    let debitedCup = 0, debitedUsd = 0;
    const originalCup = parseFloat(userFrom.cup) || 0;
    const originalUsd = parseFloat(userFrom.usd) || 0;

    try {

    // Buscar usuario destino
    let targetUserId = null;
    let targetUser = null;
    if (!isNaN(to) && typeof to === 'number' || !isNaN(parseInt(to))) {
        targetUserId = parseInt(to);
        const { data } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', targetUserId)
            .single();
        targetUser = data;
    } else {
        let username = to.replace(/^@/, '');
        const { data } = await supabase
            .from('users')
            .select('*')
            .eq('username', username)
            .maybeSingle();
        if (data) {
            targetUser = data;
            targetUserId = data.telegram_id;
        }
    }
    if (!targetUser) {
        return res.status(404).json({ error: 'Usuario destino no encontrado' });
    }
    if (targetUserId === parseInt(from)) {
        return res.status(400).json({ error: selfTransferErrorMessage });
    }

    // Regla: USD solo se transfiere desde saldo USD.
    // Otras monedas sí pueden usar saldo combinado CUP + USD.
    const debitPlan = await buildRealBalanceDebitPlan(userFrom, parsedAmount, currency);
    if (!debitPlan.ok) {
        return res.status(400).json({
            error: debitPlan.errorMessage || `❌ Saldo insuficiente. Disponible: ${debitPlan.totalAvailableCUP.toFixed(2)} CUP.`
        });
    }

    // Debitar origen
    await supabase
        .from('users')
        .update({
            cup: (parseFloat(userFrom.cup) || 0) - debitPlan.cupDebit,
            usd: (parseFloat(userFrom.usd) || 0) - debitPlan.usdDebit,
            updated_at: new Date()
        })
        .eq('telegram_id', from);
    debitDone = true;
    debitedCup = debitPlan.cupDebit || 0;
    debitedUsd = debitPlan.usdDebit || 0;

    // ---------- ACREDITAR AL RECEPTOR (LÓGICA ROBUSTA) ----------
    const { data: freshTarget } = await supabase
        .from('users')
        .select('*')
        .eq('telegram_id', targetUserId)
        .single();
    const targetBefore = freshTarget || targetUser;

    // Valores reales de la BD antes de cualquier cambio
    const targetCupBefore = parseFloat(targetBefore.cup) || 0;
    const targetUsdBefore = parseFloat(targetBefore.usd) || 0;
    let targetBonus = (() => {
        const raw = targetBefore.bonus_cup;
        return (raw !== null && raw !== undefined && !isNaN(parseFloat(raw))) ? parseFloat(raw) : 0;
    })();

    const originalTargetBonus = targetBonus; // Bono real antes de la transferencia

    const hasMainBalanceBefore = (targetCupBefore > 0) || (targetUsdBefore > 0);
    const hasApprovedDep = await userHasApprovedDeposit(targetUserId);
    const isCompletelyNew = !hasApprovedDep && !hasMainBalanceBefore;

    const rateUSD = await getExchangeRateUSD();
    const minDepositCUP = await getMinDepositCUP();
    const minDepositUSD = await getMinDepositUSD();

    const thresholdForBonusMigration = currency === 'USD'
    ? minDepositUSD * rateUSD
    : minDepositCUP;

    let finalCup = targetCupBefore;
    let finalUsd = targetUsdBefore;
    let finalBonus = targetBonus;
    let bonusMovedCup = 0; // Para notificación

    // Paso 1: Ubicar el monto transferido
    if (isCompletelyNew) {
        // El importe va al bono, convertido a CUP
        if (currency === 'CUP') {
            finalBonus += parsedAmount;
        } else if (currency === 'USD') {
            finalBonus += parsedAmount * rateUSD;
        }
    } else {
        // Ya tiene saldo → acreditar en la moneda enviada
        if (currency === 'CUP') {
            finalCup += parsedAmount;
        } else if (currency === 'USD') {
            finalUsd += parsedAmount;
        }
    }

    // Paso 2: Migración del bono (si el total en CUP alcanza el mínimo)
    if (finalBonus > 0) {
        const totalEquivalentCUP = finalCup
            + (finalUsd * rateUSD)
            + finalBonus;

        if (totalEquivalentCUP >= thresholdForBonusMigration - 0.001) {
            // Determinar cuánto bono proviene de esta transferencia (si la hubo)
            if (isCompletelyNew && currency === 'USD') {
                const transferWorthCUP = parsedAmount * rateUSD;

                finalUsd += parsedAmount;
                finalCup += originalTargetBonus + transferWorthCUP;
                bonusMovedCup = originalTargetBonus;
                finalBonus = 0;
            } else {
                // Caso general: todo el bono pasa a CUP
                finalCup += finalBonus;
                bonusMovedCup = originalTargetBonus; // ✅ solo el bono previo
                finalBonus = 0;
            }
        }
    }

    // Guardar en BD
    const targetUpdatePayload = {
        cup: finalCup,
        usd: finalUsd,
        bonus_cup: finalBonus,
        bonus_updated_by_admin: null,
        updated_at: new Date()
    };
    await supabase.from('users')
        .update(targetUpdatePayload)
        .eq('telegram_id', targetUserId);

    // Notificar al receptor (formato original adaptado)
    try {
        const fromName = (userFrom?.first_name || userFrom?.username) ? 
            (userFrom.first_name || userFrom.username) : String(from);
        let message = `🔄 <b>Has recibido una transferencia</b>\n\n` +
            `👤 De: ${escapeHTML(fromName)}\n`;

        if (currency === 'USD') {
            message += `💰 Monto: ${parsedAmount} USD\n` + `ℹ️ Con tu saldo USD también puedes transferir en CUP; además retirar en CUP, USDT, TRX o MLC según los métodos disponibles.\n`;
        } else {
            message += `💰 Monto: ${parsedAmount} CUP\n`;
        }

        if (isCompletelyNew) {
            if (bonusMovedCup > 0) {
                message += `🎁 Tu bono de bienvenida de ${originalTargetBonus.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
            } else if (finalBonus > 0) {
                if (currency === 'USD') {
                    const addedCUP = (parsedAmount * rateUSD).toFixed(2);
                    message += `🎁 Han sido añadidos ${addedCUP} CUP a tu bono de bienvenida actual.\n`;
                } else {
                    message += `🎁 Han sido añadidos ${parsedAmount.toFixed(2)} CUP a tu bono de bienvenida actual.\n`;
                }
            }
        }

        message += `📊 Saldo actualizado.`;

        if (bot && bot.telegram && typeof bot.telegram.sendMessage === 'function') {
            await bot.telegram.sendMessage(targetUserId, message, { parse_mode: 'HTML' });
        } else {
            if (BOT_TOKEN) {
                await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                    chat_id: targetUserId,
                    text: message,
                    parse_mode: 'HTML'
                }).catch(() => {});
            }
        }
    } catch (e) {
        console.warn('No se pudo enviar notificación de transferencia via bot:', e?.message || e);
    }

    const responsePayload = { success: true, bonusMovedCup };
    if (idempotencyKey) {
        transferIdempotencyStore.set(idempotencyKey, { response: responsePayload, timestamp: Date.now() });
    }
    res.json(responsePayload);
    } catch (e) {
        console.error('Error en POST /api/transfer:', e?.message || e);
        if (debitDone) {
            try {
                const { data: cur } = await supabase.from('users')
                    .select('cup, usd').eq('telegram_id', from).single();
                await supabase.from('users').update({
                    cup: (parseFloat(cur?.cup) || 0) + debitedCup,
                    usd: (parseFloat(cur?.usd) || 0) + debitedUsd,
                    bonus_updated_by_admin: null,
                    updated_at: new Date()
                }).eq('telegram_id', from);
            } catch (rollbackErr) {
                console.error('Error en rollback de transferencia:', rollbackErr?.message || rollbackErr);
            }
        }
        if (!res.headersSent) {
            return res.status(500).json({ error: 'Error al procesar la transferencia. Si el saldo fue debitado, contacta al administrador.' });
        }
    }
});

// --- Registro de apuestas ---
// --- Cerrar modal del bot al resolver desde la web (sin tocar BD) ---
// ctx opcional { lottery, betType, canonSet, force } para cerrar SOLO si el modal
// pendiente corresponde al mismo contexto (evita cancelar modales de otra lotería/tipo).
const closeBotLimitModal = async (telegramUserId, ctx = {}) => {
    try {
        const botInst = require('./bot.js');
        const botRef = botInst.default || botInst;
        const uidNum = Number(telegramUserId);
        if (!uidNum || !botRef || !botRef.telegram || !botRef.pendingLimitModals) return;

        // Helper to generate composite key (must match bot.js getModalKey)
        const getModalKey = (lottery, betType, uid) => `${lottery}:${betType}:${uid}`;

        let pending = null;
        let modalKey = null;

        // If lottery and betType are provided, use composite key directly
        if (ctx.lottery && ctx.betType) {
            modalKey = getModalKey(ctx.lottery, ctx.betType, uidNum);
            pending = botRef.pendingLimitModals.get(modalKey);
        } else {
            // Fallback: iterate to find matching entry for this user
            for (const [key, entry] of botRef.pendingLimitModals.entries()) {
                const entryUid = Number(entry?.fromId);
                if (entryUid === uidNum) {
                    pending = entry;
                    modalKey = key;
                    break;
                }
            }
        }

        if (!pending || !modalKey) return;

        // Match contextual: si hay evidencia de no-relación, no tocar el modal ajeno.
        if (!ctx.force) {
            const hasCtx = ctx.lottery || ctx.betType || ctx.canonSet;
            if (hasCtx) {
                if (ctx.betType && pending.betType && String(ctx.betType) !== String(pending.betType)) return;
                if (ctx.lottery && pending.lottery && String(ctx.lottery) !== String(pending.lottery)) return;
                if (ctx.canonSet && pending.canon) {
                    try {
                        const cReq = ctx.canonSet instanceof Set ? ctx.canonSet : new Set(Array.isArray(ctx.canonSet) ? ctx.canonSet : [...ctx.canonSet]);
                        const cPend = new Set(Array.isArray(pending.canon) ? pending.canon : [...pending.canon]);
                        if (cReq.size > 0 && cPend.size > 0 && !setsIntersect(cReq, cPend)) return;
                    } catch (e) {}
                }
            }
        }
        try {
            await botRef.telegram.editMessageText(pending.chatId, pending.messageId, undefined, String.fromCharCode(10060) + ' Apuesta cancelada.', { reply_markup: { inline_keyboard: [] } });
        } catch (e) {}
        try {
            if (botRef.localSession && pending.fromId != null) {
                const chatIdKey = pending.chatId != null ? pending.chatId : pending.fromId;
                const key = chatIdKey + ':' + pending.fromId;
                const sess = botRef.localSession.getSession ? botRef.localSession.getSession(key) : null;
                if (sess && (sess.pendingBetOverride || sess.pendingMaxedOverride)) {
                    if (sess.pendingBetOverride) delete sess.pendingBetOverride;
                    if (sess.pendingMaxedOverride) delete sess.pendingMaxedOverride;
                    await botRef.localSession.saveSession(key, sess);
                }
            }
        } catch (e) {}
        botRef.pendingLimitModals.delete(modalKey);
    } catch (e) {}
};

app.post('/api/bets', async (req, res) => {
    const { lottery, betType, rawText, sessionId, betId } = req.body;
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId || !lottery || !betType || !rawText) {
        return res.status(400).json({ error: 'Faltan datos' });
    }
    return await withUserBetLock(userId, async () => {

    if (!sessionId) {
        return res.status(400).json({ error: 'No hay una sesión de juego activa' });
    }
    const { data: activeSession } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', sessionId)
        .eq('status', 'open')
        .maybeSingle();
    if (!activeSession) {
        return res.status(400).json({ error: 'La sesión de juego no está activa' });
    }

    const user = await getOrCreateUser(parseInt(userId));
    const parsed = parseBetMessage(rawText, betType);
    if (!parsed.ok) {
        return res.status(400).json({ error: '❌ Formato inválido. Por favor, formula correctamente tu apuesta.' });
    }

    let totalUSD = parsed.totalUSD;
    let totalCUP = parsed.totalCUP;
    let effectiveRawText = rawText;
    if (totalUSD === 0 && totalCUP === 0) {
        return res.status(400).json({ error: 'Debes especificar un monto válido' });
    }
    const { data: priceData } = await supabase
        .from('play_prices')
        .select('min_cup, min_usd, max_cup, max_usd')
        .eq('bet_type', betType)
        .single();

    const minCup = priceData?.min_cup || 0;
    const minUsd = priceData?.min_usd || 0;

    // Validar mínimos por ítem individual
    for (const item of parsed.items) {
        const itCup = item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
        const itUsd = item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
        if (itCup > 0 && minCup && itCup < parseFloat(minCup)) {
            return res.status(400).json({ error: `❌ Mínimo en CUP: ${parseFloat(minCup).toFixed(2)}` });
        }
        if (itUsd > 0 && minUsd && itUsd < parseFloat(minUsd)) {
            return res.status(400).json({ error: `❌ Mínimo en USD: ${parseFloat(minUsd).toFixed(2)}` });
        }
    }

    // La apuesta en edición se lee ANTES de validar los máximos acumulados.
    // Motivo: la apuesta editada queda EXCLUIDA de `existingTotals`, así que para
    // saber si el usuario solo intentó apostar más a números que ya estaban al
    // máximo hay que conocer el monto que esa misma jugada ya tiene. Con los datos
    // cargados aquí, `maxedExceeders` y `betTotalsByNum` pueden sumar ambas partes.
    // La misma apuesta se reutiliza más abajo para el reembolso y el UPDATE.
    let existingBet = null;
    if (betId) {
        const { data: foundBet } = await supabase.from('bets').select('*').eq('id', betId).maybeSingle();
        if (!foundBet) return res.status(404).json({ error: 'Jugada no encontrada' });
        if (parseInt(foundBet.user_id) !== parseInt(userId)) return res.status(403).json({ error: 'No autorizado para editar esta jugada' });

        // El tipo de la petición debe coincidir con el de la jugada guardada: el
        // UPDATE de más abajo no cambia bet_type, así que un tipo distinto
        // dejaría items parseados en un tipo que nunca se persiste.
        if (betType !== foundBet.bet_type) {
            return res.status(400).json({ error: 'No se puede editar: el tipo de apuesta no coincide con la jugada original' });
        }

        if (foundBet.session_id) {
            const { data: session } = await supabase.from('lottery_sessions').select('status').eq('id', foundBet.session_id).maybeSingle();
            if (!session || session.status !== 'open') return res.status(400).json({ error: 'No se puede editar: sesión cerrada' });
            // Los límites acumulados se calculan contra la sesión del body: si no
            // es la sesión de la jugada, se excluirían/aplicarían topes de otra sesión.
            if (String(foundBet.session_id) !== String(sessionId)) {
                return res.status(400).json({ error: 'No se puede editar: la jugada pertenece a otra sesión' });
            }
        }
        existingBet = foundBet;
    }

    // Validar máximos acumulados por número único
    const limitCheck = await validateBetLimits(parsed.items, betType, priceData, {
        userId,
        sessionId: sessionId || null,
        excludeBetId: betId || null
    });
    // Números ya apostados a su máximo que la jugada no puede aumentar. No se
    // bloquean: se pregunta y, al continuar, esos números quedan en su tope
    // (conservando el monto que ya tenían, o en 0 si no les cabe nada) y se
    // aplica el resto de la jugada. Aplica igual al editar y al registrar una
    // apuesta nueva.
    let maxedFlow = null;
    // Números que el usuario eligió omitir al confirmar el modal clásico. Se
    // devuelven al cliente para que redacte el aviso en singular o plural.
    let omittedNums = [];
    // Recorte al máximo permitido (modal clásico "apostar hasta el máximo",
    // o el ⚠️ de números ya al máximo). Se devuelve al cliente para que muestre
    // el mismo aviso que el bot: "se ajustó al monto permitido".
    let clampApplied = false;
    let clampedNums = [];
    if (!limitCheck.ok) {
        const esEdicion = !!betId;
        // Montos que la apuesta en edición ya tiene por número. La jugada queda
        // fuera de `existingTotals`, así que "ya está al máximo" hay que
        // juzgarlo sumando ambas partes: esta jugada + las otras.
        const currentTotals = existingBet ? betTotalsByNum(existingBet.items, betType) : null;
        // Una sola vista, la que cuenta OTRAS jugadas Y esta misma jugada. Mirar
        // solo `existingTotals` no basta: un número cuyo tope se consumió con la
        // apuesta que se está editando —el caso normal al editarla— pasaría
        // inadvertido y la edición caería en el modal clásico de "apostar hasta
        // el máximo" en vez de preguntar con el aviso ⚠️.
        const maxedOverall = maxedExceeders(limitCheck.exceedData, currentTotals);
        const hayMaxed = maxedOverall.cup.length > 0 || maxedOverall.usd.length > 0;

        // El usuario solo intentó apostar más a uno o varios números que ya
        // estaban al máximo. Al recortar, la jugada queda idéntica a la
        // guardada (o se queda vacía): no hay nada que aplicar, así que se
        // responde con el texto exacto y se sigue editando — sin modal, sin
        // reembolso y sin tocar saldo. Va antes de cualquier aviso para no caer
        // en el modal de "omitir / apostar", que aquí devolvería un "No hubo
        // cambios" sin explicar el porqué.
        if (betId && existingBet) {
            const clampedNoop = clampItemsToMax(parsed.items, betType, limitCheck.exceedData);
            const nothingToApply = (clampedNoop.totalCUP <= 0 && clampedNoop.totalUSD <= 0)
                || betTotalsEqual(betTotalsByNum(clampedNoop.items, betType), betTotalsByNum(existingBet.items, betType));
            if (nothingToApply) {
                try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                return res.status(400).json({
                    error: maxedNoticeBlock(betType, maxedOverall, limitCheck.exceedData),
                    code: 'EDIT_NOTHING_TO_APPLY'
                });
            }
        }

        // En una apuesta NUEVA, un número ya en su tope no puede tumbar la línea
        // entera: los demás números de la jugada son válidos y el usuario debe
        // poder registrarlos. Se pregunta con el mismo aviso ⚠️ y, al continuar,
        // ese número se omite y se aplica el resto. Si el recorte no deja NADA
        // aplicable (todos los números de la línea estaban en su tope), no hay
        // nada que preguntar y sigue el error plano de siempre.
        let isMaxedFlow = hayMaxed;
        if (isMaxedFlow && !esEdicion) {
            const prueba = clampItemsToMax(parsed.items, betType, limitCheck.exceedData);
            isMaxedFlow = prueba.totalCUP > 0 || prueba.totalUSD > 0;
        }

        if (isMaxedFlow) {
            maxedFlow = maxedOverall;
            if (req.body.confirmLimitOverride === true) {
                // Re-validar límites contra BD actual antes de recortar (evita usar
                // otrosTotals obsoletos si el bot apostó mientras el modal de la web estaba abierto)
                const freshLimitCheck = await validateBetLimits(parsed.items, betType, priceData, {
                    userId,
                    sessionId: sessionId || null,
                    excludeBetId: betId || null
                });

                // Confirmado: el recorte ajusta a `máximo − otras jugadas` cada
                // número excedido. Para los que ya estaban en su tope eso es
                // justo el monto que la jugada ya tenía (se conserva su wager); el
                // número solo desaparece cuando OTRAS jugadas tenían el tope
                // entero, en cuyo caso el recorte lo deja en 0 y lo descarta.
                const numsBeforeClamp = new Set(parsed.items.map(it => String(betNumOf(it, betType))));
                const fresh = admissibleStateFor(parsed.items, betType, freshLimitCheck.exceedData);
                const clamped = fresh.clamped;
                if (clamped.totalCUP <= 0 && clamped.totalUSD <= 0) {
                    // Red de seguridad: el atajo de arriba ya corta este caso
                    // antes de ofrecer el modal. Si aun así se llegara aquí, la
                    // apuesta NO se toca (aún no se reembolsó nada): solo avisar.
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    return res.status(400).json({
                        error: maxedNoticeBlock(betType, maxedOverall, freshLimitCheck.exceedData),
                        code: 'EDIT_NOTHING_TO_APPLY'
                    });
                }
                maxedFlow.dropped = [...numsBeforeClamp]
                    .filter(n => !clamped.items.some(it => String(betNumOf(it, betType)) === n));
                // Re-validar límites contra BD actual (evita sobreapuesta si
                // el bot registró directo mientras el modal de la web estaba abierto)
                const limitCheckWeb = await checkExistingBetLimits({
                    items: clamped.items,
                    betType,
                    sessionId,
                    userId,
                    maxCup: freshLimitCheck.exceedData?.maxCup,
                    maxUsd: freshLimitCheck.exceedData?.maxUsd,
                    excludeBetId: betId || null
                });
                if (!limitCheckWeb.ok) {
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                    const nums = limitCheckWeb.exceeders || [];
                    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
                    const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
                    const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
                    const isPlural = nums.length > 1;
                    const subject = isPlural
                        ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                        : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0]}`;
                    const verb = isPlural ? 'están' : 'está';
                    const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
                    // Si el bot consumió el cupo mientras el modal estaba abierto,
                    // avisar con el monto y la moneda reales del tope consumido.
                    const maxedMsg = maxedBlockFromExceedData(betType, freshLimitCheck?.exceedData);
                    return res.status(400).json({ error: maxedMsg || genericMsg });
                }
                // Si el usuario venía del modal clásico (trae `expected*`) y el
                // monto admisible cambió mientras estaba abierto, reabrir ese
                // modal con el importe real en vez de registrar el recorte fresco
                // en silencio. Sin `expected*` (modal ⚠️) no cambia nada.
                if (!clientAdmissibleMatches(req.body, fresh)) {
                    return res.status(400).json(limitExceedConfirmablePayload(freshLimitCheck, fresh));
                }
                // Re-validación final antes del registro exitoso (evita race condition
                // si el bot registró directo entre la verificación y el registro)
                const finalLimitCheck = await checkExistingBetLimits({
                    items: clamped.items,
                    betType,
                    sessionId,
                    userId,
                    maxCup: freshLimitCheck.exceedData?.maxCup,
                    maxUsd: freshLimitCheck.exceedData?.maxUsd,
                    excludeBetId: betId || null
                });
                if (!finalLimitCheck.ok) {
                    const maxedMsg = maxedBlockFromExceedData(betType, freshLimitCheck.exceedData);
                    const genericMsg = `❌ Uno o más números ya están al monto máximo permitido. Tu jugada no se registró.`;
                    return res.status(400).json({ error: maxedMsg || genericMsg });
                }
                clampApplied = true;
                clampedNums = exceededNumsInItems(parsed.items, betType, freshLimitCheck.exceedData);
                parsed.items = clamped.items;
                totalCUP = clamped.totalCUP;
                totalUSD = clamped.totalUSD;
                effectiveRawText = serializeItemsToText(parsed.items, betType);
                let cweb;
                try {
                    try { global.resolvedBotCanon?.delete(Number(userId)); } catch (e) {}
                    cweb = canonizeItems(parsed.items, betType);
                    if (cweb.size > 0) {
                        global.resolvedWebCanon.set(Number(userId), { canonSet: cweb, betType, sessionId, lottery, at: Date.now() });
                        await killBotPendingsByCanon(userId, cweb, sessionId, betType, lottery);
                    }
                } catch (e) {}
                try { await closeBotLimitModal(userId, { lottery, betType, canonSet: cweb }); } catch (e) {}
            } else {
                try {
                    try { global.resolvedBotCanon?.delete(Number(userId)); } catch (e) {}
                    const cweb = canonizeItems(parsed.items, betType);
                    if (cweb.size > 0) {
                        global.resolvedWebCanon.set(Number(userId), { canonSet: cweb, betType, sessionId, lottery, at: Date.now() });
                        await killBotPendingsByCanon(userId, cweb, sessionId, betType, lottery);
                    }
                } catch (e) {}
                return res.status(400).json({
                    error: maxedNoticeText(betType, maxedOverall, limitCheck.exceedData, { esEdicion }),
                    code: esEdicion ? 'MAXED_NUMBERS_ON_EDIT' : 'MAXED_NUMBERS_ON_BET',
                    maxedCup: maxedOverall.cup,
                    maxedUsd: maxedOverall.usd
                });
            }
        } else if (limitCheck.confirmable) {
            // Ningún número de la línea está en su tope: todos tienen cupo libre y
            // solo hay que recortarlos. La web pregunta si se apuesta hasta el
            // máximo permitido (recorte), se omiten los excedidos o se cancela.
            // Llega también en edición, cuando no hay ningún número ya apostado al
            // máximo y por eso no se pregunta con el aviso ⚠️ de arriba.
            if (req.body.confirmLimitOverride === true) {
                // Re-validar límites contra BD actual antes de recortar (evita usar
                // otrosTotals obsoletos si el bot apostó mientras el modal de la web estaba abierto)
                const freshLimitCheck = await validateBetLimits(parsed.items, betType, priceData, {
                    userId,
                    sessionId: sessionId || null,
                    excludeBetId: betId || null
                });

                const fresh = admissibleStateFor(parsed.items, betType, freshLimitCheck.exceedData);
                const clamped = fresh.clamped;
                if (clamped.totalCUP <= 0 && clamped.totalUSD <= 0) {
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                    return res.status(400).json({ error: '❌ Después del recorte no queda monto válido en la jugada. La apuesta fue cancelada.' });
                }
                // Re-validar límites contra BD actual (evita sobreapuesta si
                // el bot registró directo mientras el modal de la web estaba abierto)
                const limitCheckWeb = await checkExistingBetLimits({
                    items: clamped.items,
                    betType,
                    sessionId,
                    userId,
                    maxCup: freshLimitCheck.exceedData?.maxCup,
                    maxUsd: freshLimitCheck.exceedData?.maxUsd,
                    excludeBetId: betId || null
                });
                if (!limitCheckWeb.ok) {
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                    const nums = limitCheckWeb.exceeders || [];
                    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
                    const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
                    const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
                    const isPlural = nums.length > 1;
                    const subject = isPlural
                        ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                        : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0]}`;
                    const verb = isPlural ? 'están' : 'está';
                    const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
                    // Si el bot consumió el cupo mientras el modal estaba abierto,
                    // avisar con el monto y la moneda reales del tope consumido.
                    const maxedMsg = maxedBlockFromExceedData(betType, freshLimitCheck?.exceedData);
                    return res.status(400).json({ error: maxedMsg || genericMsg });
                }
                // El usuario confirmó un monto admisible concreto en el modal.
                // Si mientras estaba abierto otra vía (p. ej. el bot) consumió
                // cupo, el recorte fresco ya no coincide: se reabre el modal con
                // el monto real y NO se registra ni se marca como resuelta.
                if (!clientAdmissibleMatches(req.body, fresh)) {
                    return res.status(400).json(limitExceedConfirmablePayload(freshLimitCheck, fresh));
                }
                // Re-validación final antes del registro exitoso (evita race condition
                // si el bot registró directo entre la verificación y el registro)
                const finalLimitCheck = await checkExistingBetLimits({
                    items: clamped.items,
                    betType,
                    sessionId,
                    userId,
                    maxCup: freshLimitCheck.exceedData?.maxCup,
                    maxUsd: freshLimitCheck.exceedData?.maxUsd,
                    excludeBetId: betId || null
                });
                if (!finalLimitCheck.ok) {
                    const maxedMsg = maxedBlockFromExceedData(betType, freshLimitCheck.exceedData);
                    const genericMsg = `❌ Uno o más números ya están al monto máximo permitido. Tu jugada no se registró.`;
                    return res.status(400).json({ error: maxedMsg || genericMsg });
                }
                // Marcar resuelto desde web por intersección y matar pendings del bot
                try {
                    try { global.resolvedBotCanon?.delete(Number(userId)); } catch (e) {}
                    const cweb = canonizeItems(parsed.items, betType);
                    if (cweb.size > 0) {
                        global.resolvedWebCanon.set(Number(userId), { canonSet: cweb, betType, sessionId, lottery, at: Date.now() });
                        await killBotPendingsByCanon(userId, cweb, sessionId, betType, lottery);
                    }
                } catch (e) {}
                clampApplied = true;
                clampedNums = exceededNumsInItems(parsed.items, betType, freshLimitCheck.exceedData);
                parsed.items = clamped.items;
                totalCUP = clamped.totalCUP;
                totalUSD = clamped.totalUSD;
                effectiveRawText = serializeItemsToText(parsed.items, betType);
                try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
            } else if (req.body.omitLimitOverride === true) {
                // Re-validar límites contra BD actual antes de omitir (evita usar
                // otrosTotals obsoletos si el bot apostó mientras el modal de la web estaba abierto)
                const freshLimitCheck = await validateBetLimits(parsed.items, betType, priceData, {
                    userId,
                    sessionId: sessionId || null,
                    excludeBetId: betId || null
                });

                // Marcar resuelto desde web por intersección
                try {
                    try { global.resolvedBotCanon?.delete(Number(userId)); } catch (e) {}
                    const cweb = canonizeItems(parsed.items, betType);
                    if (cweb.size > 0) {
                        global.resolvedWebCanon.set(Number(userId), { canonSet: cweb, betType, sessionId, lottery, at: Date.now() });
                        await killBotPendingsByCanon(userId, cweb, sessionId, betType, lottery);
                    }
                } catch (e) {}
                const omitted = omitExceededNumbers(parsed.items, betType, freshLimitCheck.exceedData);
                omittedNums = [...new Set(omitted.omittedItems.map(it => String(betNumOf(it, betType))))];
                if (omitted.totalCUP <= 0 && omitted.totalUSD <= 0) {
                    const isCentena = betType === 'centena';
                    // Si la jugada se canceló por quedarle un solo número omitido,
                    // el aviso va en singular; con varios (o ninguno, que no debería
                    // pasar aquí) se mantiene el plural de siempre.
                    const one = omitted.omittedItems.length === 1;
                    const article = isCentena ? (one ? 'la' : 'todas las') : (one ? 'el' : 'todos los');
                    const typeWord = (betType === 'fijo' || betType === 'corridos') ? (one ? 'número' : 'números')
                        : isCentena ? (one ? 'centena' : 'centenas')
                            : betType === 'parle' ? (one ? 'parlet' : 'parlets') : betType;
                    const adjective = isCentena ? (one ? 'apostada' : 'apostadas') : (one ? 'apostado' : 'apostados');
                    const cancelMsgBase = `❌ Has omitido ${article} ${typeWord} ${adjective}. Por lo cual la jugada queda cancelada`;
                    // En EDICIÓN, si "No, omitirlo(s)" deja la jugada sin nada que
                    // guardar, se cancela de verdad (reembolso + borrado), así que el
                    // aviso lo dice. Ocurre antes de tocar saldo y dentro de
                    // withUserBetLock, igual que el resto del flujo de edición.
                    if (betId && existingBet) {
                        try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                        try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                        await cancelBetAndRefund(existingBet, user);
                        const updatedUser = await getOrCreateUser(parseInt(userId));
                        return res.json({
                            success: true,
                            betCancelled: true,
                            message: `${cancelMsgBase} y el saldo reembolsado.`,
                            omittedNums,
                            updatedUser
                        });
                    }
                    // Apuesta nueva: nunca se descontó saldo, así que no hay nada
                    // que reembolsar y el aviso no lo menciona.
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                    return res.status(400).json({ error: `${cancelMsgBase}.` });
                }
                // Re-validar límites contra BD actual (evita sobreapuesta si
                // el bot registró directo mientras el modal de la web estaba abierto)
                const limitCheckWeb = await checkExistingBetLimits({
                    items: omitted.items,
                    betType,
                    sessionId,
                    userId,
                    maxCup: freshLimitCheck.exceedData?.maxCup,
                    maxUsd: freshLimitCheck.exceedData?.maxUsd,
                    excludeBetId: betId || null
                });
                if (!limitCheckWeb.ok) {
                    try { await closeBotLimitModal(userId, { lottery, betType, canonSet: canonizeItems(parsed.items, betType) }); } catch (e) {}
                    try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
                    const nums = limitCheckWeb.exceeders || [];
                    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
                    const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
                    const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
                    const isPlural = nums.length > 1;
                    const subject = isPlural
                        ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                        : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0]}`;
                    const verb = isPlural ? 'están' : 'está';
                    const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
                    // Si el bot consumió el cupo mientras el modal estaba abierto,
                    // avisar con el monto y la moneda reales del tope consumido.
                    const maxedMsg = maxedBlockFromExceedData(betType, freshLimitCheck?.exceedData);
                    return res.status(400).json({ error: maxedMsg || genericMsg });
                }
                // El usuario confirmó omitir con un monto admisible concreto en el modal.
                // Si mientras estaba abierto el bot consumió cupo, el recorte fresco
                // ya no coincide: reabrir el modal con el monto real y NO registrar.
                const freshOmit = admissibleStateFor(parsed.items, betType, freshLimitCheck.exceedData);
                if (!clientAdmissibleMatches(req.body, freshOmit)) {
                    return res.status(400).json(limitExceedConfirmablePayload(freshLimitCheck, freshOmit));
                }
                parsed.items = omitted.items;
                totalCUP = omitted.totalCUP;
                totalUSD = omitted.totalUSD;
                effectiveRawText = serializeItemsToText(parsed.items, betType);
                try { global.resolvedWebCanon?.delete(Number(userId)); } catch (e) {}
            } else {
                const fresh = admissibleStateFor(parsed.items, betType, limitCheck.exceedData);
                return res.status(400).json(limitExceedConfirmablePayload(limitCheck, fresh));
            }
        } else {
            // Ningún número excedido tiene cupo libre: todos están ya apostados a
            // su tope, así que el aviso correcto es el de "ya fue apostado a su
            // máximo permitido" y no el genérico de "excede el monto máximo".
            if (hayMaxed) {
                return res.status(400).json({ error: maxedNoticeBlock(betType, maxedOverall, limitCheck.exceedData) });
            }
            return res.status(400).json({ error: limitCheck.error });
        }
    }

    // Si NO se está editando (no se proporcionó betId), verificar tempranamente
    // que el usuario tenga saldo suficiente (cup + bonus_cup) para cubrir la apuesta.
    // En el caso de edición el flujo más abajo reembolsa primero la apuesta anterior
    // y luego vuelve a intentar descontar, por lo que esta verificación impediría
    // la edición legítima; por eso solo la aplicamos para nuevas apuestas.
    if (!betId) {
        const userCup = parseFloat(user.cup) || 0;
        const userBonusCup = parseFloat(user.bonus_cup) || 0;
        const availableCupNow = userCup + userBonusCup;
        if (totalCUP > 0 && availableCupNow < totalCUP) {
            return res.status(400).json({ error: '❌ Saldo CUP insuficiente. Por favor, recarga', debug: { userCup, userBonusCup, availableCupNow, totalCUP, parsed } });
        }
    }

    // Helper para parsear floats seguros
    const safe = v => isNaN(parseFloat(v)) ? 0 : parseFloat(v);

    // Si se proporciona betId -> actualizar apuesta existente (reembolso + aplicar nueva)
    // `existingBet` ya está cargado y validado más arriba (antes de los límites),
    // porque su contenido es necesario para detectar que la edición no tiene
    // nada que aplicar.
    if (betId) {
        // --- La edición no cambió nada: cortar ANTES de tocar saldo/comisión ---
        // Al editar, la jugada se excluye de `existingTotals`, así que el monto
        // admisible es el hueco libre de las OTRAS jugadas. Si ese hueco coincide con
        // lo que esta jugada ya tenía, `clampItemsToMax` devuelve exactamente los
        // mismos items. Antes esto se guardaba como si fuera una edición real
        // (reembolso, recálculo de comisión, aviso al referido y UPDATE sin efecto).
        if (betTotalsEqual(betTotalsByNum(parsed.items, betType), betTotalsByNum(existingBet.items, betType))) {
            return res.json({
                success: true,
                noChanges: true,
                bet: existingBet,
                updatedUser: user
            });
        }

        // --- Datos de la apuesta original y balances actuales del apostador ---
        const { data: uBefore } = await supabase.from('users').select('usd,cup,bonus_cup').eq('telegram_id', userId).single();
        const beforeUsd = safe(uBefore.usd);
        const beforeCup = safe(uBefore.cup);
        const beforeBonus = safe(uBefore.bonus_cup);

        const oldBonusUsed = safe(existingBet.bonus_used_cup);
        const oldCostCup = safe(existingBet.cost_cup);
        const oldCostUsd = safe(existingBet.cost_usd);

        // ---------- REVERTIR COMISIÓN ANTERIOR (SIN NOTIFICAR AÚN) ----------
        let referrerStateAfterRevert = { cup: 0, usd: 0, bonus_cup: 0 };
        let revertReady = false;
        let oldReferrerId = null;

        if (existingBet.referrer_id && existingBet.commission_amount > 0) {
            oldReferrerId = existingBet.referrer_id;
            const oldCommission = parseFloat(existingBet.commission_amount);
            const oldDestination = existingBet.commission_destination || 'cup';
            const oldBonusBefore = parseFloat(existingBet.referrer_bonus_before) || 0;

            const { data: oldReferrer } = await supabase
                .from('users')
                .select('cup, usd, bonus_cup')
                .eq('telegram_id', oldReferrerId)
                .single();

            if (oldReferrer) {
                let cupAfter = parseFloat(oldReferrer.cup) || 0;
                let usdAfter = parseFloat(oldReferrer.usd) || 0;
                let bonusAfter = parseFloat(oldReferrer.bonus_cup) || 0;

                // 1. Revertir la comisión en sí
                if (oldDestination === 'cup') {
                    cupAfter = Math.max(0, cupAfter - oldCommission);
                } else if (oldDestination === 'usd') {
                    usdAfter = Math.max(0, usdAfter - oldCommission);
                } else if (oldDestination === 'bonus_cup') {
                    if (bonusAfter >= oldCommission) {
                        bonusAfter -= oldCommission;
                    } else {
                        const remaining = oldCommission - bonusAfter;
                        cupAfter = Math.max(0, cupAfter - remaining);
                        bonusAfter = 0;
                    }
                }

                // 2. Revertir migración del bono si ocurrió
                if (oldBonusBefore > 0) {
                    const toReturn = Math.min(cupAfter, oldBonusBefore);
                    if (toReturn > 0) {
                        cupAfter -= toReturn;
                        bonusAfter += toReturn;
                    }
                }

                referrerStateAfterRevert = { cup: cupAfter, usd: usdAfter, bonus_cup: bonusAfter };
                revertReady = true;
                // ❗️ NO se envía notificación aquí
            }
        }

        // ---------- REEMBOLSAR ANTIGUA APUESTA AL USUARIO ----------
        let finalCup = beforeCup + (oldCostCup - oldBonusUsed);
        let finalBonus = beforeBonus + oldBonusUsed;
        let finalUsd = beforeUsd + oldCostUsd;

        // ---------- VALIDACIÓN DE SALDO SUFICIENTE (NUEVA) ----------
        if (totalCUP > 0) {
            const availableCup = finalCup + finalBonus;
            if (availableCup < totalCUP) {
                return res.status(400).json({ error: '❌ Saldo CUP insuficiente para la edición. Por favor, recarga.' });
            }
        }
        if (totalUSD > 0) {
            if (finalUsd < totalUSD) {
                return res.status(400).json({ error: '❌ Saldo USD insuficiente para la edición. Por favor, recarga.' });
            }
        }

        // ---------- REVERTIR COMISIÓN ANTERIOR EN LA BD ----------
        // Se persiste SIEMPRE (independiente de comparaciones de IDs), para que el
        // saldo del referidor quede sin la comisión vieja antes de acreditar la nueva.
        if (oldReferrerId && revertReady) {
            const revertUpdatePayload = {
                cup: referrerStateAfterRevert.cup,
                usd: referrerStateAfterRevert.usd,
                bonus_cup: referrerStateAfterRevert.bonus_cup,
                updated_at: new Date()
            };
            if (referrerStateAfterRevert.cup > 0 || referrerStateAfterRevert.usd > 0) {
                revertUpdatePayload.bonus_updated_by_admin = null;
            }
            const { error: revertPersistError } = await supabase
                .from('users')
                .update(revertUpdatePayload)
                .eq('telegram_id', oldReferrerId);
            if (revertPersistError) {
                console.error('Error revirtiendo comisión anterior en edición:', revertPersistError);
                return res.status(500).json({ error: 'Error al procesar la edición' });
            }
        }

        // ---------- CALCULAR NUEVA COMISIÓN (SOLO CUP) ----------
        let newCommissionData = null;
        const { data: userWithRef } = await supabase
            .from('users')
            .select('ref_by')
            .eq('telegram_id', userId)
            .single();

        if (userWithRef && userWithRef.ref_by) {
            const newReferrerId = userWithRef.ref_by;
            // Volver a leer el saldo del referidor: si es el mismo referidor, ya
            // quedó sin la comisión vieja gracias a la reversión persistida arriba.
            const { data: fetched } = await supabase
                .from('users')
                .select('cup, usd, bonus_cup')
                .eq('telegram_id', newReferrerId)
                .single();
            const newReferrer = fetched || { cup: 0, usd: 0, bonus_cup: 0 };

            const usdRate = await getExchangeRateUSD();
            let effectiveRate = await getReferralCommissionRate();

            // Conservar tasa efectiva si ya existía comisión en CUP
            if (existingBet.commission_amount > 0 && existingBet.commission_currency === 'CUP') {
                const oldTotalCUP = parseFloat(existingBet.cost_cup || 0) + parseFloat(existingBet.cost_usd || 0) * usdRate;
                if (oldTotalCUP > 0) {
                    effectiveRate = parseFloat(existingBet.commission_amount) / oldTotalCUP;
                }
            }

            const newTotalCostCUP = (totalCUP || 0) + ((totalUSD || 0) * usdRate);
            const newCommissionCUP = newTotalCostCUP * effectiveRate;

            if (newCommissionCUP > 0) {
                let newCup = parseFloat(newReferrer.cup) || 0;
                let newUsd = parseFloat(newReferrer.usd) || 0;
                let newBonus = parseFloat(newReferrer.bonus_cup) || 0;

                const hasMainBalance = (newCup > 0) || (newUsd > 0);
                const hasOnlyBonus = (!hasMainBalance && newBonus > 0);
                let destination = 'cup';
                let bonusMovedCup = 0;

                if (hasMainBalance) {
                    newCup += newCommissionCUP;
                } else if (hasOnlyBonus) {
                    const minDepositCUP = await getMinDepositCUP();
                    if ((newBonus + newCommissionCUP) >= minDepositCUP - 0.001) {
                        newCup += newBonus + newCommissionCUP;
                        bonusMovedCup = newBonus;
                        newBonus = 0;
                    } else {
                        newBonus += newCommissionCUP;
                        destination = 'bonus_cup';
                    }
                } else {
                    newCup += newCommissionCUP;
                }

                const updatePayload = { updated_at: new Date() };
                if (newCup !== (parseFloat(newReferrer.cup) || 0)) updatePayload.cup = newCup;
                if (newBonus !== (parseFloat(newReferrer.bonus_cup) || 0)) updatePayload.bonus_cup = newBonus;

                newCommissionData = {
                    referrer_id: newReferrerId,
                    commission_amount: newCommissionCUP,
                    commission_currency: 'CUP',
                    commission_destination: destination,
                    bonusMovedCup: bonusMovedCup,
                    // Guardamos los saldos finales para escribirlos después
                    referrer_cup: newCup,
                    referrer_bonus_cup: newBonus
                };

                const bettorName = user.first_name || user.username || `ID ${userId}`;

                // --- Notificación ÚNICA al referidor ---
                if (bonusMovedCup > 0) {
                    // Con migración de bono
                    const bonusMovedStr = bonusMovedCup.toFixed(2);
                    const notifyMsg = `ℹ️ Tu referido <b>${escapeHTML(bettorName)}</b> ha editado el monto de una apuesta. Tu saldo actual ha cambiado. Por favor, consulta.\n🎁 Tu bono de bienvenida de ${bonusMovedStr} CUP se ha movido a tu saldo principal.\n📊 Saldo actualizado.`;
                    try {
                        if (bot && bot.telegram) {
                            await bot.telegram.sendMessage(newReferrerId, notifyMsg, { parse_mode: 'HTML' });
                        } else {
                            await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                                chat_id: newReferrerId,
                                text: notifyMsg,
                                parse_mode: 'HTML'
                            }).catch(() => {});
                        }
                    } catch (e) {}
                } else {
                    // Sin migración, solo aviso genérico. Si la comisión se acreditó
                    // al bono (destination === 'bonus_cup'), hablamos de "bono";
                    // si fue al saldo principal, se mantiene "saldo".
                    const balanceWord = destination === 'bonus_cup' ? 'bono' : 'saldo';
                    try {
                        const genericMsg = `ℹ️ Tu referido <b>${escapeHTML(bettorName)}</b> ha editado el monto de una apuesta. Tu ${balanceWord} actual ha cambiado. Por favor, consulta.`;
                        if (bot && bot.telegram) {
                            await bot.telegram.sendMessage(newReferrerId, genericMsg, { parse_mode: 'HTML' });
                        } else {
                            await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                                chat_id: newReferrerId,
                                text: genericMsg,
                                parse_mode: 'HTML'
                            }).catch(() => {});
                        }
                    } catch (e) {}
                }
            }
        }

        // ========== PERSISTIR COMISIÓN NUEVA (SOLO SI LA VALIDACIÓN FUE EXITOSA) ==========
        // La reversión de la comisión anterior ya quedó persistida más arriba,
        // de modo que aquí solo se acredita la comisión nueva sobre ese saldo.
        if (newCommissionData && newCommissionData.referrer_id) {
            const commissionUpdatePayload = {
                cup: newCommissionData.referrer_cup,
                bonus_cup: newCommissionData.referrer_bonus_cup,
                updated_at: new Date()
            };
            if (newCommissionData.referrer_cup > 0) {
                commissionUpdatePayload.bonus_updated_by_admin = null;
            }
            const { error: editCommissionError } = await supabase
                .from('users')
                .update(commissionUpdatePayload)
                .eq('telegram_id', newCommissionData.referrer_id);
            if (editCommissionError) {
                // Solo se registra: abortar aquí dejaría la comisión vieja revertida
                // sin la nueva, y un reintento la revertiría dos veces.
                console.error('Error acreditando comisión nueva en edición:', {
                    betId,
                    referrerId: newCommissionData.referrer_id,
                    commission: newCommissionData.commission_amount,
                    error: editCommissionError
                });
            }
        }

        // Revertir bono restante si el referidor quedó por debajo del umbral
        if (oldReferrerId && String(oldReferrerId) !== String(newCommissionData?.referrer_id || '')) {
            await revertBonusIfBelowThreshold(oldReferrerId);
        }
        if (newCommissionData?.referrer_id) {
            await revertBonusIfBelowThreshold(newCommissionData.referrer_id);
        }

        // ---------- DESCONTAR NUEVA APUESTA ----------
        let nuevoBonusUsed = 0;
        if (totalCUP > 0) {
            const cupDisponible = finalCup;
            const cupADebitar = Math.min(cupDisponible, totalCUP);
            finalCup -= cupADebitar;
            const remainingCUP = totalCUP - cupADebitar;
            if (remainingCUP > 0) {
                const bonusADebitar = Math.min(finalBonus, remainingCUP);
                finalBonus -= bonusADebitar;
                nuevoBonusUsed = bonusADebitar;
            }
        }
        if (totalUSD > 0) {
            finalUsd -= totalUSD;
        }

        // Actualizar saldos del usuario
        const { error: userUpdateError } = await supabase
            .from('users')
            .update({ cup: finalCup, usd: finalUsd, bonus_cup: finalBonus, updated_at: new Date() })
            .eq('telegram_id', userId);

        if (userUpdateError) {
            console.error('Error aplicando actualización de saldos para edición:', userUpdateError);
            return res.status(500).json({ error: 'Error al procesar la edición' });
        }

        // Construir el objeto de actualización de la apuesta
        const updateBetPayload = {
            raw_text: effectiveRawText,
            items: parsed.items,
            cost_usd: totalUSD,
            cost_cup: totalCUP,
            bonus_used_cup: nuevoBonusUsed,
            updated_at: new Date()
        };
        if (newCommissionData) {
            updateBetPayload.referrer_id = newCommissionData.referrer_id;
            updateBetPayload.commission_amount = newCommissionData.commission_amount;
            updateBetPayload.commission_currency = newCommissionData.commission_currency;
            updateBetPayload.commission_destination = newCommissionData.commission_destination;
            updateBetPayload.referrer_bonus_before = newCommissionData.bonusMovedCup || 0;
        } else {
            updateBetPayload.referrer_id = null;
            updateBetPayload.commission_amount = 0;
            updateBetPayload.commission_currency = 'CUP';
            updateBetPayload.commission_destination = null;
            updateBetPayload.referrer_bonus_before = 0;
        }

        // Guardar apuesta actualizada
        const { data: updatedBet, error: updateError } = await supabase
            .from('bets')
            .update(updateBetPayload)
            .eq('id', betId)
            .select()
            .single();

        if (updateError) {
            console.error('Error actualizando apuesta:', updateError);
            return res.status(500).json({ error: 'Error al actualizar la apuesta' });
        }

        const updatedUser = await getOrCreateUser(parseInt(userId));
        // Si el recorte descartó números ya apostados a su máximo, se devuelven
        // para que la web lo diga explícitamente en el aviso de "Jugada editada".
        // omittedNums es lo mismo pero para lo que el usuario eligió omitir.
        return res.json({
            success: true,
            bet: updatedBet,
            updatedUser,
            droppedMaxedNums: (maxedFlow?.dropped || []).map(String),
            omittedNums,
            clamped: clampApplied,
            clampedNums
        });
    }

    // Flujo normal: crear nueva apuesta y guardar cost_usd/cost_cup
    let newUsd = safe(user.usd);
    let newBonus = safe(user.bonus_cup);
    let newCup = safe(user.cup);

    if (totalUSD > 0) {
        if (newUsd < totalUSD) return res.status(400).json({ error: '❌ Saldo USD insuficiente. Por favor, recarga.' });
        newUsd -= totalUSD;
    }

    if (totalCUP > 0) {
        // Permitir usar bono en CUP además del saldo CUP
        const availableCupTotal = newCup + newBonus;
        if (availableCupTotal < totalCUP) return res.status(400).json({ error: '❌ Saldo CUP insuficiente. Por favor, recarga' });
        if (newCup >= totalCUP) {
            newCup -= totalCUP;
        } else {
            const deficit = totalCUP - newCup;
            newBonus = Math.max(0, newBonus - deficit);
            newCup = 0;
        }
    }

    //---------- Cambios hechos por Luis David ----------//
    // Calcular desglose del pago
    
    let bonusUsed = 0;
    if (totalCUP > 0) {
        const cupBalance = parseFloat(user.cup) || 0;
        const cupDebit = Math.min(cupBalance, totalCUP);
        bonusUsed = totalCUP - cupDebit;
    }

    await supabase.from('users').update({ usd: newUsd, bonus_cup: newBonus, cup: newCup, updated_at: new Date() }).eq('telegram_id', userId);

    // Anadida la nueva variable (usdUsed)

    // placed_at y updated_at se escriben con el MISMO instante para que una jugada recién
    // registrada nunca parezca "editada" (si updated_at se deja en manos del DEFAULT/trigger
    // de la BD, un desfase de reloj entre el servidor y la base da falsos positivos).
    const placedAt = new Date();
    const { data: bet, error: betError } = await supabase.from('bets').insert({ user_id: parseInt(userId), lottery, session_id: sessionId, bet_type: betType, raw_text: effectiveRawText, items: parsed.items, cost_usd: totalUSD, cost_cup: totalCUP, bonus_used_cup: bonusUsed, placed_at: placedAt, updated_at: placedAt }).select().single();
    if (betError) {
        console.error('Error insertando apuesta:', betError);
        return res.status(500).json({ error: 'Error al registrar la apuesta' });
    }

    // ==========    ==========
    if (bet && !betId) {
        const { data: userWithRef } = await supabase
            .from('users')
            .select('ref_by')
            .eq('telegram_id', userId)
            .single();

        if (userWithRef && userWithRef.ref_by) {
            const referrerId = userWithRef.ref_by;
            const referrerName = user.first_name || user.username || 'Usuario';
            const referralRate = await getReferralCommissionRate();

            // Obtener datos del referidor
            const { data: referrer } = await supabase
                .from('users')
                .select('cup, usd, bonus_cup')
                .eq('telegram_id', referrerId)
                .single();

            if (referrer) {
                // ========== LÓGICA ORIGINAL UNIFICADA A CUP ==========
                const usdRate = await getExchangeRateUSD();
                const totalCostCUP = (totalCUP || 0) + ((totalUSD || 0) * usdRate);
                const commissionCUP = totalCostCUP * referralRate;

                if (commissionCUP > 0) {
                    let newCup = parseFloat(referrer.cup) || 0;
                    let newUsd = parseFloat(referrer.usd) || 0;
                    let newBonus = parseFloat(referrer.bonus_cup) || 0;

                    const hasMainBalance = (newCup > 0) || (newUsd > 0);
                    const hasOnlyBonus = (!hasMainBalance && newBonus > 0);

                    let destination = 'cup';
                    let bonusMovedCup = 0;

                    if (hasMainBalance) {
                        newCup += commissionCUP;
                        destination = 'cup';
                    } else if (hasOnlyBonus) {
                        const minDepositCUP = await getMinDepositCUP();
                        if ((newBonus + commissionCUP) >= minDepositCUP - 0.001) {
                            newCup += newBonus + commissionCUP;
                            bonusMovedCup = newBonus;
                            newBonus = 0;
                            destination = 'cup';
                        } else {
                            newBonus += commissionCUP;
                            destination = 'bonus_cup';
                        }
                    } else {
                        newCup += commissionCUP;
                        destination = 'cup';
                    }

                    const updatePayload = { updated_at: new Date() };
                    if (newCup !== (parseFloat(referrer.cup) || 0)) updatePayload.cup = newCup;
                    if (newBonus !== (parseFloat(referrer.bonus_cup) || 0)) updatePayload.bonus_cup = newBonus;
                    if (newCup > (parseFloat(referrer.cup) || 0)) updatePayload.bonus_updated_by_admin = null;

                    const { error: newCommissionError } = await supabase
                        .from('users')
                        .update(updatePayload)
                        .eq('telegram_id', referrerId);
                    if (newCommissionError) {
                        console.error('Error acreditando comisión en apuesta nueva:', {
                            betId: bet.id,
                            referrerId,
                            commission: commissionCUP,
                            error: newCommissionError
                        });
                    }

                    let notifyMessage = `🔄 Has recibido una referencia\n\n` +
                        `👤 De: ${escapeHTML(referrerName)}\n` +
                        `💰 Monto: ${commissionCUP.toFixed(2)} CUP\n`;
                    
                    if (bonusMovedCup > 0) {
                        // Migración del bono al principal
                        notifyMessage += `🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
                    } else if (destination === 'bonus_cup') {
                        // Se añadió al bono sin migrar
                        notifyMessage += `🎁 La referencia ha sido añadida a tu bono de bienvenida actual.\n`;
                    } else {
                        notifyMessage += `🎁 La referencia ha sido añadida a tu saldo principal.\n`;
                    }
                    notifyMessage += `📊 Saldo actualizado.`;

                    try {
                        if (bot && bot.telegram) {
                            await bot.telegram.sendMessage(referrerId, notifyMessage, { parse_mode: 'HTML' });
                        } else {
                            await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                                chat_id: referrerId,
                                text: notifyMessage,
                                parse_mode: 'HTML'
                            }).catch(() => {});
                        }
                    } catch (e) {
                        console.warn('Error notificando al referidor:', e.message);
                    }

                    const { error: betCommissionError } = await supabase
                        .from('bets')
                        .update({
                            referrer_id: referrerId,
                            commission_amount: commissionCUP,
                            commission_currency: 'CUP',
                            commission_destination: destination,
                            referrer_bonus_before: bonusMovedCup
                        })
                        .eq('id', bet.id);
                    if (betCommissionError) {
                        console.error('Error registrando comisión en la apuesta nueva:', {
                            betId: bet.id,
                            referrerId,
                            commission: commissionCUP,
                            error: betCommissionError
                        });
                    }
                }
            }
        }
    }
    const updatedUser = await getOrCreateUser(parseInt(userId));
    res.json({
        success: true,
        bet,
        updatedUser,
        droppedMaxedNums: (maxedFlow?.dropped || []).map(String),
        omittedNums,
        clamped: clampApplied,
        clampedNums
    });
    });
});

// Revertir bono migrado si el referidor quedó por debajo del umbral
// Solo aplica cuando: sin depósitos propios, cup < minDepCUP, bonus_cup = 0
async function revertBonusIfBelowThreshold(referrerId) {
    if (!referrerId || await userHasApprovedDeposit(referrerId)) return;

    const { data: activeBets } = await supabase
        .from('bets')
        .select('referrer_bonus_before')
        .eq('referrer_id', referrerId)
        .gt('referrer_bonus_before', 0);

    const totalBonusMigrated = (activeBets || [])
        .reduce((sum, b) => sum + (parseFloat(b.referrer_bonus_before) || 0), 0);
    if (totalBonusMigrated <= 0) return;

    const minDepCUP = await getMinDepositCUP();
    const { data: ref } = await supabase
        .from('users')
        .select('cup, bonus_cup')
        .eq('telegram_id', referrerId)
        .single();

    let rCup = parseFloat(ref?.cup) || 0;
    let rBonus = parseFloat(ref?.bonus_cup) || 0;

    if (rCup < minDepCUP && rBonus === 0) {
        const toReturn = Math.min(rCup, totalBonusMigrated);
        if (toReturn > 0) {
            await supabase
                .from('users')
                .update({ cup: rCup - toReturn, bonus_cup: rBonus + toReturn, updated_at: new Date() })
                .eq('telegram_id', referrerId);
        }
    }
}

// --- Cancelar jugada ---
// ========== CANCELAR UNA JUGADA (reembolso + borrado) ==========
// Revierte la comisión del referidor (si la hubo), reembolsa al apostador lo que
// gastó —incluido el bono usado— y elimina la fila de `bets`. Es la misma lógica
// de siempre de /api/bets/:id/cancel, extraída para poder reutilizarla cuando una
// EDICIÓN se queda sin números al elegir "No, omitirlo(s)".
async function cancelBetAndRefund(bet, user) {
    const bettorId = parseInt(bet.user_id);
    //----------- Cambios hechos por Luis David -----------//
    // ========== REVERTIR COMISIÓN DEL REFERIDOR (SIMPLIFICADO) ==========
    if (bet.referrer_id && bet.commission_amount > 0) {
        const referrerId = bet.referrer_id;
        const commissionAmount = parseFloat(bet.commission_amount);
        const destination = bet.commission_destination || 'cup';

        const { data: referrer } = await supabase
            .from('users')
            .select('cup, usd, bonus_cup')
            .eq('telegram_id', referrerId)
            .single();

        if (referrer) {
            let newCup = parseFloat(referrer.cup) || 0;
            let newUsd = parseFloat(referrer.usd) || 0;
            let newBonus = parseFloat(referrer.bonus_cup) || 0;
            let deductedFromBonus = false;

            if (destination === 'cup') {
                newCup = Math.max(0, newCup - commissionAmount);
            } else if (destination === 'usd') {
                newUsd = Math.max(0, newUsd - commissionAmount);
            } else if (destination === 'bonus_cup') {
                if (newBonus >= commissionAmount) {
                    newBonus -= commissionAmount;
                    deductedFromBonus = true;
                } else {
                    const remaining = commissionAmount - newBonus;
                    newCup = Math.max(0, newCup - remaining);
                    newBonus = 0;
                }
            }

            await supabase
                .from('users')
                .update({ cup: newCup, usd: newUsd, bonus_cup: newBonus, updated_at: new Date() })
                .eq('telegram_id', referrerId);

            // ===== REVERTIR MIGRACIÓN DEL BONO POR COMISIÓN =====
            const bonusMoved = parseFloat(bet.referrer_bonus_before) || 0;
            if (bonusMoved > 0 && bet.referrer_id) {
                const { data: refAfter } = await supabase
                    .from('users')
                    .select('cup, bonus_cup')
                    .eq('telegram_id', bet.referrer_id)
                    .single();
                if (refAfter) {
                    let cupA = parseFloat(refAfter.cup) || 0;
                    let bonA = parseFloat(refAfter.bonus_cup) || 0;
                    const toReturn = Math.min(cupA, bonusMoved);
                    if (toReturn > 0) {
                        cupA -= toReturn;
                        bonA += toReturn;
                        await supabase
                            .from('users')
                            .update({ cup: cupA, bonus_cup: bonA, updated_at: new Date() })
                            .eq('telegram_id', bet.referrer_id);
                    }
                }
            }

            // Revertir bono restante si el referidor quedó por debajo del umbral
            await revertBonusIfBelowThreshold(bet.referrer_id);

            // Notificar al referidor (mantener lógica existente o usar la simplificada)
            try {
                const bettorName = user.first_name || user.username || `ID ${bettorId}`;
                const userName = user.first_name || user.username || `ID ${bettorId}`;

                const referralRate = await getReferralCommissionRate();
                const percent = referralRate * 100;
                // Formateo limpio: sin decimales si es entero, o hasta 2 decimales
                const percentStr = (percent % 1 === 0 ? percent.toFixed(0) : percent.toFixed(2)) + '%';
                const balanceWord = deductedFromBonus ? 'bono' : 'saldo';
                await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                    chat_id: referrerId,
                    text: `⚠️ Tu referido <b>${escapeHTML(bettorName)}</b> ha removido una apuesta. Ha sido restado de tu ${balanceWord} actual el ${percentStr} del monto retirado en la apuesta removida.`,
                    parse_mode: 'HTML'
                });
            } catch (e) {}
        }
    }

    //---------- Cambios hechos por Luis David ----------//
    // Eliminamos la vieja logica y calcular los nuevos parametros introducidos

    let newCup = parseFloat(user.cup) || 0;
    let newUsd = parseFloat(user.usd) || 0;
    let newBonus = parseFloat(user.bonus_cup) || 0;

    // Usar el desglose guardado en la apuesta
    const bonusUsed = parseFloat(bet.bonus_used_cup) || 0;
    const costCup = parseFloat(bet.cost_cup) || 0;
    const costUsd = parseFloat(bet.cost_usd) || 0;

    newCup += (costCup - bonusUsed);
    newBonus += bonusUsed;
    newUsd += costUsd;

    await supabase
        .from('users')
        .update({ usd: newUsd, cup: newCup, bonus_cup: newBonus, bonus_updated_by_admin: null, updated_at: new Date() })
        .eq('telegram_id', bettorId);

    await supabase
        .from('bets')
        .delete()
        .eq('id', bet.id);
}

app.post('/api/bets/:id/cancel', async (req, res) => {
    const { id } = req.params;
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(400).json({ error: 'Falta userId' });

    const { data: bet } = await supabase
        .from('bets')
        .select('*')
        .eq('id', id)
        .eq('user_id', userId)
        .single();

    if (!bet) return res.status(404).json({ error: 'Jugada no encontrada' });

    if (bet.session_id) {
        const { data: session } = await supabase
            .from('lottery_sessions')
            .select('status')
            .eq('id', bet.session_id)
            .single();
        if (!session || session.status !== 'open') {
            return res.status(400).json({ error: 'No se puede cancelar: sesión cerrada' });
        }
    }

    const user = await getOrCreateUser(parseInt(userId));

    await cancelBetAndRefund(bet, user);

    const updatedUser = await getOrCreateUser(parseInt(userId));
    res.json({ success: true, updatedUser });
});

// --- Historial de apuestas ---
app.get('/api/user/:userId/bets', async (req, res) => {
    const { userId } = req.params;
    const { data } = await supabase
        .from('bets')
        .select('*')
        .eq('user_id', userId)
        .order('placed_at', { ascending: false });
    const bets = data || [];

    // La apuesta solo guarda session_id; para poder mostrar el turno (y su emoji)
    // junto al nombre de la lotería hay que leerlo de la sesión. Una sola consulta
    // con los session_id distintos del usuario, nunca una por apuesta. Se trocea
    // por si el historial tiene muchos session_id: una lista enorme en el `in`
    // podría pasar del límite de longitud de la petición y romper la pantalla.
    const sessionIds = [...new Set(bets.map(b => b.session_id).filter(Boolean))];
    const slotBySession = {};
    const SESSION_CHUNK = 500;
    for (let i = 0; i < sessionIds.length; i += SESSION_CHUNK) {
        const { data: sessions } = await supabase
            .from('lottery_sessions')
            .select('id, time_slot')
            .in('id', sessionIds.slice(i, i + SESSION_CHUNK));
        (sessions || []).forEach(s => { slotBySession[s.id] = s.time_slot; });
    }

    res.json(bets.map(b => ({ ...b, time_slot: b.session_id != null ? (slotBySession[b.session_id] ?? null) : null })));
});

// --- Verificar si el usuario tiene un retiro pendiente ---
app.get('/api/user/:userId/pending-withdraw', async (req, res) => {
    const { userId } = req.params;
    const { data } = await supabase
        .from('withdraw_requests')
        .select('id')
        .eq('user_id', userId)
        .eq('status', 'pending')
        .limit(1);
    res.json({ pending: !!(data && data.length > 0) });
});

// --- Cantidad de referidos ---
app.get('/api/user/:userId/referrals/count', async (req, res) => {
    const { userId } = req.params;
    const { count } = await supabase
        .from('users')
        .select('*', { count: 'exact', head: true })
        .eq('ref_by', userId);
    res.json({ count: count || 0 });
});

//---------- Cambios hechos por Luis David ----------//
// --- Estadísticas completas de referidos (para la web) ---
app.get('/api/user/:userId/referrals', async (req, res) => {
    const { userId } = req.params;
    const refUserId = parseInt(userId);
    if (isNaN(refUserId)) return res.status(400).json({ error: 'ID de usuario inválido' });

    try {
        // 1. Obtener lista de referidos
        const { data: referidos, error: refError } = await supabase
            .from('users')
            .select('telegram_id, first_name, username')
            .eq('ref_by', refUserId);

        if (refError) {
            console.error('Error fetching referrals:', refError);
            return res.status(500).json({ error: 'Error al consultar referidos' });
        }

        const totalReferidos = referidos?.length || 0;
        let totalAportadoCUP = 0;
        let referredList = [];

        if (totalReferidos > 0) {
            // 2. Obtener comisiones generadas por referidos
            const { data: comisiones, error: comError } = await supabase
                .from('bets')
                .select('user_id, commission_amount, commission_currency')
                .eq('referrer_id', refUserId)
                .gt('commission_amount', 0);

            if (comError) {
                console.error('Error fetching commissions:', comError);
                // Continuamos sin datos de comisiones
            }

            const aportePorUsuario = new Map();
            // Inicializar con todos los referidos
            for (const ref of referidos) {
                const nombre = ref.username ? `@${ref.username}` : (ref.first_name || `ID ${ref.telegram_id}`);
                aportePorUsuario.set(ref.telegram_id, { telegram_id: ref.telegram_id, name: nombre, totalCUP: 0 });
            }

            // Procesar comisiones
            if (comisiones && comisiones.length > 0) {
                const tasaUSD = await getExchangeRateUSD();
                for (const com of comisiones) {
                    const userIdRef = com.user_id;
                    const amount = parseFloat(com.commission_amount) || 0;
                    const currency = com.commission_currency;
                    let amountCUP = 0;
                    if (currency === 'USD') {
                        amountCUP = amount * tasaUSD;
                    } else { // CUP
                        amountCUP = amount;
                    }
                    const entry = aportePorUsuario.get(userIdRef);
                    if (entry) {
                        entry.totalCUP += amountCUP;
                    }
                }
            }

            // Convertir a array y ordenar por mayor aporte
            const listado = Array.from(aportePorUsuario.values())
                .sort((a, b) => b.totalCUP - a.totalCUP);

            totalAportadoCUP = listado.reduce((sum, u) => sum + u.totalCUP, 0);
            referredList = listado;
        }

        res.json({
            referralCount: totalReferidos,
            totalEarnedCUP: totalAportadoCUP,
            referredUsers: referredList
        });
    } catch (error) {
        console.error('Error obteniendo estadísticas de referidos:', error);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// ========== ENDPOINTS DE ADMIN ==========

// --- Añadir método de depósito ---

// --- Obtener mínimos de transferencia ---
app.get('/api/admin/transfer-mins', requireAdmin, async (req, res) => {
    const minCup = await getTransferMinCUP();
    const minUsd = await getTransferMinUSD();
    res.json({ min_cup: minCup, min_usd: minUsd });
});

// --- Establecer mínimos de transferencia ---
app.put('/api/admin/transfer-mins', requireAdmin, async (req, res) => {
    const { min_cup, min_usd } = req.body;
    if (min_cup === undefined || min_usd === undefined) {
        return res.status(400).json({ error: 'Faltan min_cup o min_usd' });
    }
    const cupVal = parseFloat(min_cup);
    const usdVal = parseFloat(min_usd);
    if (isNaN(cupVal) || cupVal < 0 || isNaN(usdVal) || usdVal < 0) {
        return res.status(400).json({ error: 'Valores inválidos' });
    }

    // Verificar si los valores son iguales a los actuales
    const currentMinCup = await getTransferMinCUP();
    const currentMinUsd = await getTransferMinUSD();
    if (currentMinCup !== null && currentMinUsd !== null &&
        cupVal === currentMinCup && usdVal === currentMinUsd) {
        return res.status(400).json({ error: 'Estos valores ya están registrados.' });
    }

    await setTransferMins(cupVal, usdVal);
    res.json({ success: true });
});

app.post('/api/admin/deposit-methods', requireAdmin, async (req, res) => {
    const { name, card, confirm, currency, min_amount, max_amount } = req.body;
    if (!name || !card || !confirm || !currency) {
        return res.status(400).json({ error: 'Faltan campos obligatorios' });
    }
    const validCurrencies = ['CUP', 'USD', 'USDT', 'TRX', 'MLC'];
    if (!validCurrencies.includes(currency)) {
        return res.status(400).json({ error: 'Moneda no válida' });
    }
    const insertData = {
        name,
        card,
        confirm,
        currency,
        min_amount: min_amount !== undefined ? (min_amount === 0 ? null : min_amount) : null,
        max_amount: max_amount !== undefined ? (max_amount === 0 ? null : max_amount) : null
    };
    const { data, error } = await supabase
        .from('deposit_methods')
        .insert(insertData)
        .select()
        .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// --- Editar método de depósito ---
app.put('/api/admin/deposit-methods/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { name, card, confirm, currency, min_amount, max_amount } = req.body;
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (card !== undefined) updateData.card = card;
    if (confirm !== undefined) updateData.confirm = confirm;
    if (currency !== undefined) {
        const validCurrencies = ['CUP', 'USD', 'USDT', 'TRX', 'MLC'];
        if (!validCurrencies.includes(currency)) return res.status(400).json({ error: 'Moneda no válida' });
        updateData.currency = currency;
    }
    if (min_amount !== undefined) updateData.min_amount = min_amount === 0 ? null : min_amount;
    if (max_amount !== undefined) updateData.max_amount = max_amount === 0 ? null : max_amount;
    updateData.updated_at = new Date();

    const { data, error } = await supabase
        .from('deposit_methods')
        .update(updateData)
        .eq('id', id)
        .select()
        .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// --- Eliminar método de depósito ---
app.delete('/api/admin/deposit-methods/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { error } = await supabase
        .from('deposit_methods')
        .delete()
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

// --- Añadir método de retiro ---
app.post('/api/admin/withdraw-methods', requireAdmin, async (req, res) => {
    const { name, card, confirm, currency, min_amount, max_amount } = req.body;
    if (!name || !card || !currency) {
        return res.status(400).json({ error: 'Nombre, instrucción y moneda obligatorios' });
    }
    const validCurrencies = ['CUP', 'USD', 'USDT', 'TRX', 'MLC'];
    if (!validCurrencies.includes(currency)) {
        return res.status(400).json({ error: 'Moneda no válida' });
    }
    const insertData = {
        name,
        card,
        confirm: confirm || 'ninguno',
        currency,
        min_amount: min_amount !== undefined ? (min_amount === 0 ? null : min_amount) : null,
        max_amount: max_amount !== undefined ? (max_amount === 0 ? null : max_amount) : null
    };
    const { data, error } = await supabase
        .from('withdraw_methods')
        .insert(insertData)
        .select()
        .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// --- Editar método de retiro ---
app.put('/api/admin/withdraw-methods/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { name, card, confirm, currency, min_amount, max_amount } = req.body;
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (card !== undefined) updateData.card = card;
    if (confirm !== undefined) updateData.confirm = confirm;
    if (currency !== undefined) {
        const validCurrencies = ['CUP', 'USD', 'USDT', 'TRX', 'MLC'];
        if (!validCurrencies.includes(currency)) return res.status(400).json({ error: 'Moneda no válida' });
        updateData.currency = currency;
    }
    if (min_amount !== undefined) updateData.min_amount = min_amount === 0 ? null : min_amount;
    if (max_amount !== undefined) updateData.max_amount = max_amount === 0 ? null : max_amount;
    updateData.updated_at = new Date();

    const { data, error } = await supabase
        .from('withdraw_methods')
        .update(updateData)
        .eq('id', id)
        .select()
        .single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// --- Eliminar método de retiro ---
app.delete('/api/admin/withdraw-methods/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { error } = await supabase
        .from('withdraw_methods')
        .delete()
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

app.get('/api/admin/config', requireAdmin, async (req, res) => {
    const bonus = await getBonusCupDefault();
    const rate = await getReferralCommissionRate();
    res.json({ bonusCupDefault: bonus, referralRate: rate });
});

app.put('/api/admin/config', requireAdmin, async (req, res) => {
    const { bonusCupDefault, referralRate } = req.body;
    if (bonusCupDefault !== undefined) {
        // Mismo criterio que las tasas de cambio: no reescribir el bono si el admin confirma el valor actual.
        // El epsilon absorbe ruido de coma flotante sin tapar un cambio real (el input va en pasos de 0.01).
        const currentBonus = await getBonusCupDefault();
        if (Math.abs(currentBonus - parseFloat(bonusCupDefault)) < 1e-9) {
            return res.status(409).json({ error: 'Este valor ya está registrado.' });
        }
        await supabase.from('app_config').upsert({ key: 'bonus_cup_default', value: bonusCupDefault.toString() }, { onConflict: 'key' });
    }
    if (referralRate !== undefined) {
        // Misma regla que PUT /api/admin/referral-rate: no reescribir la comisión si no cambia.
        const current = await getReferralCommissionRate();
        if (Math.abs(current - parseFloat(referralRate)) < 1e-9) {
            return res.status(409).json({ error: 'Esta comisión ya está registrada.' });
        }
        await supabase.from('app_config').upsert({ key: 'referral_commission_rate', value: referralRate.toString() }, { onConflict: 'key' });
    }
    res.json({ success: true });
});

// ========== ESTADO ACTUAL DE RETIROS ==========
app.get('/api/withdraw-status', async (req, res) => {
    const available = await isWithdrawTime();
    const start = await getWithdrawTimeStart();
    const end = await getWithdrawTimeEnd();
    res.json({ available, start, end });
});

// --- Actualizar tasas de cambio ---
app.put('/api/admin/exchange-rate/usd', requireAdmin, async (req, res) => {
    const { rate } = req.body;
    if (!rate || rate <= 0) return res.status(400).json({ error: 'Tasa inválida' });
    const current = await getExchangeRateUSD();
    if (current === rate) return res.status(409).json({ error: 'Esta tasa ya está registrada.' });
    await setExchangeRateUSD(rate);
    await updateDepositMinimums();
    res.json({ success: true });
});

app.put('/api/admin/exchange-rate/mlc', requireAdmin, async (req, res) => {
    const { rate } = req.body;
    if (!rate || rate <= 0) return res.status(400).json({ error: 'Tasa inválida' });
    const current = await getExchangeRateMLC();
    if (current === rate) return res.status(409).json({ error: 'Esta tasa ya está registrada.' });
    const result = await setExchangeRateMLC(rate);
    if (!result.ok) {
        return res.status(500).json({
            error: 'No se pudo actualizar la tasa MLC. Verifica que exista la columna rate_mlc en exchange_rate.'
        });
    }
    await updateDepositMinimums();
    res.json({ success: true });
});

app.put('/api/admin/exchange-rate/usdt', requireAdmin, async (req, res) => {
    const { rate } = req.body;
    if (!rate || rate <= 0) return res.status(400).json({ error: 'Tasa inválida' });
    const current = await getExchangeRateUSDT();
    if (current === rate) return res.status(409).json({ error: 'Esta tasa ya está registrada.' });
    await setExchangeRateUSDT(rate);
    await updateDepositMinimums();
    res.json({ success: true });
});

app.put('/api/admin/exchange-rate/trx', requireAdmin, async (req, res) => {
    const { rate } = req.body;
    if (!rate || rate <= 0) return res.status(400).json({ error: 'Tasa inválida' });
    const current = await getExchangeRateTRX();
    if (current === rate) return res.status(409).json({ error: 'Esta tasa ya está registrada.' });
    await setExchangeRateTRX(rate);
    await updateDepositMinimums();
    res.json({ success: true });
});

function formatRateDelta(diff) {
    if (diff == null || diff === 0) return '';
    const arrow = diff > 0 ? '🔺' : '🔻';
    const val = parseFloat(diff.toFixed(2));
    return ` ${arrow}${val > 0 ? '+' : ''}${val}`;
}

// Enviar broadcast de tasas actuales a todos los usuarios (super admin)
app.post('/api/admin/send-rate-update', requireAdmin, async (req, res) => {
    try {
        const { data } = await supabase.from('exchange_rate').select('*').eq('id', 1).single();
        const rate = data?.rate ?? 110;
        const rate_usdt = data?.rate_usdt ?? 110;
        const rate_trx = data?.rate_trx ?? 1;
        const rate_mlc = data?.rate_mlc ?? 110;

        const currentRates = { rate, rate_usdt, rate_trx, rate_mlc };
        const prev = bot.lastBroadcastRates;
        if (prev &&
            prev.rate === rate &&
            prev.rate_usdt === rate_usdt &&
            prev.rate_trx === rate_trx &&
            prev.rate_mlc === rate_mlc) {
            return res.status(400).json({ error: 'Estas tasas ya están registradas.' });
        }
        bot.lastBroadcastRates = currentRates;

        const now = moment().tz(TIMEZONE);
        const dateStr = now.format('DD/MM/YYYY');
        const timeStr = now.format('h:mm A');
        const lines = [
            '💹 Tasas de Cambio del Día',
            '🕐 Actualizado por ADMIN:',
            `📅 ${dateStr} ${timeStr}`,
            '',
            'Mercado Informal',
            `💵 USD: ${rate.toFixed(2)} CUP${formatRateDelta(prev ? rate - prev.rate : null)}`,
            `🪙 USDT: ${rate_usdt.toFixed(2)} CUP${formatRateDelta(prev ? rate_usdt - prev.rate_usdt : null)}`,
            `🪙 TRX: ${rate_trx.toFixed(2)} CUP${formatRateDelta(prev ? rate_trx - prev.rate_trx : null)}`,
            `🏦 MLC: ${rate_mlc.toFixed(2)} CUP${formatRateDelta(prev ? rate_mlc - prev.rate_mlc : null)}`,
            '',
            '📊 Tasas actualizadas.',
            '',
            '🔄 ¡Listo para tus transacciones!',
        ];
        const message = lines.join('\n');

        const { data: users } = await supabase.from('users').select('telegram_id');
        const errorsToIgnore = ['chat not found', 'bot was blocked by the user', 'user is deactivated'];
        let sent = 0, failed = 0;
        for (const u of users || []) {
            try {
                await bot.telegram.sendMessage(u.telegram_id, message, { parse_mode: 'HTML' });
                sent++;
            } catch (e) {
                const msg = (e?.message || '').toLowerCase();
                if (msg.includes('blocked by the user')) {
                    await recordBotBlock(u.telegram_id);
                }
                if (!errorsToIgnore.some(f => msg.includes(f))) failed++;
            }
        }
        res.json({ success: true, sent, failed });
    } catch (e) {
        console.error('[AdminSendRates] Error:', e.message);
        res.status(500).json({ error: 'Error al enviar la actualización de tasas.' });
    }
});

// Obtener la tasa de comisión actual
app.get('/api/admin/referral-rate', requireAdmin, async (req, res) => {
    const rate = await getReferralCommissionRate();
    res.json({ rate });
});

// Actualizar la tasa de comisión
app.put('/api/admin/referral-rate', requireAdmin, async (req, res) => {
    const { rate } = req.body;
    if (rate === undefined || isNaN(parseFloat(rate)) || parseFloat(rate) < 0) {
        return res.status(400).json({ error: 'Tasa inválida' });
    }
    // La tasa se guarda como fracción (5% -> 0.05), misma unidad que recibe este endpoint.
    // El epsilon absorbe ruido de coma flotante sin tapar un cambio real (0.01pp = 1e-4).
    const current = await getReferralCommissionRate();
    if (Math.abs(current - parseFloat(rate)) < 1e-9) {
        return res.status(409).json({ error: 'Esta comisión ya está registrada.' });
    }
    await supabase
        .from('app_config')
        .upsert({ key: 'referral_commission_rate', value: rate.toString() }, { onConflict: 'key' });
    res.json({ success: true });
});

// --- Actualizar precios de jugada ---
app.put('/api/admin/play-prices/:betType', requireAdmin, async (req, res) => {
    const { betType } = req.params;
    const { payout_multiplier, min_cup, min_usd, max_cup, max_usd } = req.body;
    const updateData = { updated_at: new Date() };
    if (payout_multiplier !== undefined) updateData.payout_multiplier = payout_multiplier;
    if (min_cup !== undefined) updateData.min_cup = min_cup;
    if (min_usd !== undefined) updateData.min_usd = min_usd;
    if (max_cup !== undefined) updateData.max_cup = max_cup === 0 ? null : max_cup;
    if (max_usd !== undefined) updateData.max_usd = max_usd === 0 ? null : max_usd;

    const { error } = await supabase
        .from('play_prices')
        .update(updateData)
        .eq('bet_type', betType);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

// --- Configurar mínimo retiro ---
app.post('/api/admin/min-withdraw', requireAdmin, async (req, res) => {
    const { value } = req.body;
    if (!value || value <= 0) return res.status(400).json({ error: 'Valor inválido' });
    await setMinWithdrawUSD(value);
    res.json({ success: true });
});

// --- Obtener sesiones de una fecha ---
app.get('/api/admin/lottery-sessions', requireAdmin, async (req, res) => {
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: 'Falta fecha' });
    const { data } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('date', date);
    const sessions = data || [];
    if (sessions.length > 0) {
        const { data: betCounts } = await supabase
            .from('bets')
            .select('session_id, id', { count: 'exact' })
            .in('session_id', sessions.map(s => s.id));
        const bySession = {};
        (betCounts || []).forEach(b => {
            bySession[String(b.session_id)] = (bySession[String(b.session_id)] || 0) + 1;
        });
        sessions.forEach(s => { s.bet_count = bySession[String(s.id)] || 0; });
    }
    res.json(sessions);
});

// --- Crear nueva sesión ---
app.post('/api/admin/lottery-sessions', requireAdmin, async (req, res) => {
    const { lottery, time_slot } = req.body;
    if (!lottery || !time_slot) return res.status(400).json({ error: 'Faltan datos' });

    const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
    const endTime = getEndTimeFromSlot(lottery, time_slot);
    if (!endTime) {
        return res.status(400).json({ error: `La hora de cierre para el turno ${time_slot} ya pasó hoy.` });
    }

    const { data: existing } = await supabase
        .from('lottery_sessions')
        .select('id')
        .eq('lottery', lottery)
        .eq('date', today)
        .eq('time_slot', time_slot)
        .maybeSingle();

    if (existing) {
        return res.status(400).json({ error: 'Ya existe una sesión para este turno hoy' });
    }

    const { data, error } = await supabase
        .from('lottery_sessions')
        .insert({
            lottery,
            date: today,
            time_slot,
            status: 'open',
            end_time: endTime.toISOString()
        })
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });

    const region = regionMap[lottery];
    await broadcastToAllUsers(
        `🎲 <b>¡SESIÓN ABIERTA!</b> 🎲\n\n` +
        `✨ La región ${region?.emoji || '🎰'} <b>${lottery}</b> acaba de abrir su turno de <b>${time_slot}</b>.\n` +
        `💎 ¡Es tu momento! Realiza tus apuestas y llévate grandes premios.\n\n` +
        `⏰ Cierre: ${moment(endTime).tz(TIMEZONE).format('HH:mm')} (hora Cuba)\n` +
        `🍀 ¡La suerte te espera!`
    );

    res.json(data);
});

// --- Cambiar estado de sesión ---
app.post('/api/admin/lottery-sessions/toggle', requireAdmin, async (req, res) => {
    const { sessionId, status } = req.body;
    if (!sessionId || !status) return res.status(400).json({ error: 'Faltan datos' });
    if (!['open', 'closed'].includes(status)) return res.status(400).json({ error: 'Estado inválido' });

    const { data, error } = await supabase
        .from('lottery_sessions')
        .update({ status, updated_at: new Date() })
        .eq('id', sessionId)
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });

    const region = regionMap[data.lottery];
    if (status === 'open') {
        await broadcastToAllUsers(
            `🎲 <b>¡SESIÓN ABIERTA!</b> 🎲\n\n` +
            `✨ La región ${region?.emoji || '🎰'} <b>${data.lottery}</b> acaba de abrir su turno de <b>${data.time_slot}</b>.\n` +
            `💎 ¡Es tu momento! Realiza tus apuestas y llévate grandes premios.\n\n` +
            `⏰ Cierre: ${moment(data.end_time).tz(TIMEZONE).format('HH:mm')} (hora Cuba)\n` +
            `🍀 ¡La suerte te espera!`
        );
    } else {
        await broadcastToAllUsers(
            `🔴 <b>SESIÓN CERRADA</b>\n\n` +
            `🎰 ${region?.emoji || '🎰'} <b>${data.lottery}</b> - Turno <b>${data.time_slot}</b>\n` +
            `📅 Fecha: ${data.date}\n\n` +
            `❌ Ya no se reciben más apuestas.\n` +
            `🔢 Pronto anunciaremos el número ganador. ¡Mantente atento!`
        );

        // Notificación con botón de ver apuestas (solo subadmins con privilegio) - cierre manual
        const { data: rolesData } = await supabase.from('admin_roles').select('telegram_id').eq('role', 'session_exporter');
        const { count: betCount } = await supabase
            .from('bets')
            .select('*', { count: 'exact', head: true })
            .eq('session_id', data.id);
        const hasBets = (betCount || 0) > 0;
        for (const r of rolesData || []) {
            try {
                // El botón solo se envía si hay apuestas. El superadmin no hace excepción:
                // solo entra en este bucle si tiene el privilegio session_exporter (es la
                // audiencia), así que no hace falta ninguna comprobación de rol aparte.
                const showButton = hasBets;
                await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                    chat_id: Number(r.telegram_id),
                    text: `📊 <b>Jugadas</b>\n\n🎰 ${data.lottery} · <b>${data.time_slot}</b>\n📅 ${data.date}\n\n${showButton ? 'Pulsa el botón para ver las apuestas de la sesión.' : '📭 No hubo apuestas en esta sesión.'}`,
                    parse_mode: 'HTML',
                    reply_markup: showButton ? {
                        inline_keyboard: [[{ text: '👁️ Ver apuestas de la sesión', url: await buildSessionExportUrl(data.id) }]]
                    } : undefined
                });
            } catch (e) {
                console.error(`Error notificando session_exporter ${r.telegram_id}:`, e?.message || e);
            }
        }
    }

    res.json(data);
});

// --- Obtener sesiones cerradas ---
app.get('/api/admin/lottery-sessions/closed', requireAdmin, async (req, res) => {
    const { data } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('status', 'closed')
        .order('date', { ascending: false });
    res.json(data || []);
});

// --- Ver/descargar apuestas de una sesión (HTML) ---
// Acceso protegido: requiere ?token= (token aleatorio guardado en la BD para esa sesión).
app.get('/export-session/:sessionId', async (req, res) => {
    const sessionId = req.params.sessionId;
    const token = req.query[getBotUsernameParam()];

    const { data: session } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();

    if (!session) return res.status(404).send('Sesión no encontrada');

    if (!token || !session.export_token || token !== session.export_token) {
        return res.status(403).send('<!DOCTYPE html><html lang="es"><body style="font-family:sans-serif;text-align:center;padding:40px">⛔ <b>Enlace no autorizado o expirado</b></body></html>');
    }

    const { data: betsRaw, error: betsError } = await supabase
        .from('bets')
        .select('*')
        .eq('session_id', sessionId)
        .order('placed_at', { ascending: true });
    if (betsError) {
        console.error('Error cargando apuestas de la sesión:', betsError);
    }
    const bets = (betsRaw || []).map(bet => {
        // Nota: no se usan joins de Supabase porque bets.user_id/referrer_id
        // guardan users.telegram_id (PK no estándar), lo que rompía el select.
        // Se resuelve el nombre del usuario/referidor con consultas separadas.
        return {
            ...bet,
            users: bet.user_id != null ? (bet.users || {}) : {},
            referrers: bet.referrer_id != null ? (bet.referrers || {}) : {}
        };
    });
    // Enriquecer cada apuesta con first_name/username de users (paralelo por lote)
    const userIds = [...new Set(bets.map(b => b.user_id).filter(v => v != null))];
    const referrerIds = [...new Set(bets.map(b => b.referrer_id).filter(v => v != null))];
    const nameCache = {};
    const idsToFetch = [...new Set([...userIds, ...referrerIds])];
    if (idsToFetch.length > 0) {
        const { data: userRows } = await supabase
            .from('users')
            .select('telegram_id, first_name, username')
            .in('telegram_id', idsToFetch);
        (userRows || []).forEach(u => {
            nameCache[String(u.telegram_id)] = { first_name: u.first_name, username: u.username };
        });
    }
    for (const bet of bets) {
        if (bet.user_id != null && nameCache[String(bet.user_id)]) bet.users = nameCache[String(bet.user_id)];
        if (bet.referrer_id != null && nameCache[String(bet.referrer_id)]) bet.referrers = nameCache[String(bet.referrer_id)];
    }

    const download = req.query.download === '1';
    // El enlace de descarga reutiliza el mismo token ya validado (no invalida la apertura)
    const downloadUrl = exportTokenToUrl(sessionId, session.export_token, true);
    // Desde el panel del superadmin (?panel=1) se omite el botón de descarga:
    // la descarga se dispara sola al tocar "Ver apuestas". En el bot se conserva.
    const showDownload = !download && req.query.panel !== '1';
    const html = generateSessionHtml(session, bets || [], downloadUrl, showDownload);

    if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${session.lottery.replace(/\s+/g, '_')}_${(session.time_slot || '').replace(/[^\w]/g, '')}_${session.date}.html"`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(html);
});

// --- Jugadas del día (reporte diario a admins, protegido por token) ---
// Acceso protegido: requiere ?<param>=<token> (token diario guardado en app_config por el bot).
app.get('/reporte-dia/:date', async (req, res) => {
    const date = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
        return res.status(400).send('Fecha inválida');
    }

    const token = req.query[getBotUsernameParam()];
    const storedToken = await getDailyReportToken(date);
    if (!token || !storedToken || token !== storedToken) {
        return res.status(403).send('<!DOCTYPE html><html lang="es"><body style="font-family:sans-serif;text-align:center;padding:40px">⛔ <b>Enlace no autorizado o expirado</b></body></html>');
    }

    const { data: sessionsRaw, error: sessionsError } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('date', date);
    if (sessionsError) {
        console.error('Error cargando sesiones del día:', sessionsError);
    }

    const sessionIds = (sessionsRaw || []).map(s => s.id);
    let bets = [];
    if (sessionIds.length > 0) {
        const { data: betsRaw, error: betsError } = await supabase
            .from('bets')
            .select('*')
            .in('session_id', sessionIds);
        if (betsError) {
            console.error('Error cargando apuestas del día:', betsError);
        }
        bets = betsRaw || [];
    }

    const bySession = new Map();
    for (const bet of bets) {
        if (!bySession.has(bet.session_id)) bySession.set(bet.session_id, []);
        bySession.get(bet.session_id).push(bet);
    }
    const sessions = (sessionsRaw || []).map(s => ({ ...s, bets: bySession.get(s.id) || [] }));

    const download = req.query.download === '1';
    const downloadUrl = dailyReportUrl(date, storedToken, true);
    const html = generateDailyBetsHtml(date, sessions, downloadUrl, !download);

    if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="Jugadas_del_dia_${date}.html"`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(html);
});

// --- URL de apuestas de una sesión cerrada de una lotería (web panel) ---
app.get('/api/admin/session-export-url', requireAdmin, async (req, res) => {
    const { lottery, sessionId } = req.query;

    if (sessionId) {
        const { data } = await supabase
            .from('lottery_sessions')
            .select('id, lottery, time_slot, date')
            .eq('id', sessionId)
            .maybeSingle();
        if (!data) return res.status(404).json({ error: 'La sesión no existe' });
        res.json({ url: await buildSessionExportUrl(data.id), session: data });
        return;
    }

    if (!lottery) return res.status(400).json({ error: 'Falta lottery' });

    const { data } = await supabase
        .from('lottery_sessions')
        .select('id, lottery, time_slot, date')
        .eq('lottery', lottery)
        .eq('status', 'closed')
        .order('end_time', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (!data) return res.status(404).json({ error: 'No hay sesiones cerradas para esta lotería' });

    res.json({ url: await buildSessionExportUrl(data.id), session: data });
});

// --- Obtener números ganadores publicados ---
app.get('/api/admin/winning-numbers', requireAdmin, async (req, res) => {
    const { data } = await supabase
        .from('winning_numbers')
        .select('lottery, date, time_slot');
    res.json(data || []);
});

// --- Obtener ganadores de una sesión ---
app.get('/api/admin/winning-numbers/:sessionId/winners', requireAdmin, async (req, res) => {
    const { sessionId } = req.params;

    const { data: session } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();

    if (!session) return res.status(404).json({ error: 'Sesión no encontrada' });

    const { data: winning } = await supabase
        .from('winning_numbers')
        .select('numbers')
        .eq('lottery', session.lottery)
        .eq('date', session.date)
        .eq('time_slot', session.time_slot)
        .maybeSingle();

    if (!winning) {
        return res.json({ winners: [], message: 'Aún no hay número ganador' });
    }

    const winningStr = winning.numbers[0];
    const { centena, cuarteta, fijo, corridos, normalizedParles } = descomponerNumeroGanador(winningStr);

    const { data: multipliers } = await supabase
        .from('play_prices')
        .select('bet_type, payout_multiplier');
    const multiplierMap = {};
    multipliers.forEach(m => { multiplierMap[m.bet_type] = parseFloat(m.payout_multiplier) || 0; });

    const { data: bets } = await supabase
        .from('bets')
        .select('*')
        .eq('session_id', sessionId);

    const winners = [];

    for (const bet of bets || []) {
        let premioTotalUSD = 0;
        let premioTotalCUP = 0;
        const items = bet.items || [];

            for (const item of items) {
            const numero = item.numero;
            const multiplicador = multiplierMap[bet.bet_type] || 0;
            let ganado = false;

            switch (bet.bet_type) {
                case 'fijo':
                    if (numero.startsWith('D')) {
                        const digito = numero[1];
                        if (fijo.startsWith(digito)) ganado = true;
                    } else if (numero.startsWith('T')) {
                        const digito = numero[1];
                        if (fijo.endsWith(digito)) ganado = true;
                    } else {
                        if (numero === fijo) ganado = true;
                    }
                    break;
                case 'corridos':
                    if (corridos.includes(numero)) ganado = true;
                    break;
                case 'centena':
                    if (numero.startsWith('D')) {
                        const digito = numero[1];
                        if (centena.startsWith(digito)) ganado = true;
                    } else if (numero.startsWith('T')) {
                        const digito = numero[1];
                        if (centena.endsWith(digito)) ganado = true;
                    } else {
                        if (numero === centena) ganado = true;
                    }
                    break;
                case 'parle':
                    if (normalizedParles.has(normalizeParleValue(numero))) ganado = true;
                    break;
            }

            if (ganado) {
                const itemUsd = itemMontoUsd(item);
                const itemCup = itemMontoCup(item);
                premioTotalUSD += (itemUsd || 0) * multiplicador;
                premioTotalCUP += (itemCup || 0) * multiplicador;
                console.log('[ValGanador] GANÓ', {
                    session: sessionId,
                    winning: winningStr,
                    user: bet.user_id,
                    bet_type: bet.bet_type,
                    numero,
                    ganado: true,
                    montoUsd: itemUsd,
                    montoCup: itemCup,
                    corridos,
                    fijo,
                    centena
                });
            } else {
                console.log('[ValGanador] NO ganó', {
                    session: sessionId,
                    winning: winningStr,
                    user: bet.user_id,
                    bet_type: bet.bet_type,
                    numero,
                    ganado: false
                });
            }
        }

        if (premioTotalUSD > 0 || premioTotalCUP > 0) {
            const { data: user } = await supabase
                .from('users')
                .select('first_name, username')
                .eq('telegram_id', bet.user_id)
                .single();

            const bonusMoved = (globalThis.__bonusMovedByUser && globalThis.__bonusMovedByUser.get(String(bet.user_id))) || 0;
            winners.push({
                user_id: bet.user_id,
                first_name: user?.first_name || 'Usuario',
                username: user?.username || null,
                prize_usd: premioTotalUSD,
                prize_cup: premioTotalCUP,
                bonus_moved: bonusMoved,
                bet_text: bet.raw_text,
                bet_type: bet.bet_type || ''
            });
        }
    }

    res.json({ winners, winning_number: winningStr });
});

// --- Publicar número ganador ---
app.post('/api/admin/winning-numbers', requireAdmin, async (req, res) => {
    const { data: autoCfg } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'auto_publish_enabled')
        .maybeSingle();
    if ((autoCfg?.value || 'false') === 'true') {
        return res.status(400).json({ error: '❌ No se puede publicar manualmente porque está activada la publicación automática.' });
    }

    const { sessionId, winningNumber } = req.body;
    if (!sessionId || !winningNumber) return res.status(400).json({ error: 'Faltan datos' });

    const cleanNumber = winningNumber.replace(/\s+/g, '');
    if (!/^\d{7}$/.test(cleanNumber)) {
        return res.status(400).json({ error: 'El número debe tener exactamente 7 dígitos' });
    }

    const { data: session } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();

    if (!session) return res.status(404).json({ error: 'Sesión no encontrada' });

    if (session.status !== 'closed') {
        return res.status(400).json({ error: 'La sesión debe estar cerrada para publicar sus resultados' });
    }

    const { data: existingWin } = await supabase
        .from('winning_numbers')
        .select('id')
        .eq('lottery', session.lottery)
        .eq('date', session.date)
        .eq('time_slot', session.time_slot)
        .maybeSingle();

    if (existingWin) {
        return res.status(400).json({ error: 'Esta sesión ya tiene un número ganador publicado' });
    }

    const { centena, cuarteta, fijo, corridos, normalizedParles } = descomponerNumeroGanador(cleanNumber);

    const { error: insertError } = await supabase
        .from('winning_numbers')
        .insert({
            lottery: session.lottery,
            date: session.date,
            time_slot: session.time_slot,
            numbers: [cleanNumber],
            published_at: new Date()
        });

    if (insertError) return res.status(500).json({ error: insertError.message });

    const { data: multipliers } = await supabase
        .from('play_prices')
        .select('bet_type, payout_multiplier');
    const multiplierMap = {};
    multipliers.forEach(m => { multiplierMap[m.bet_type] = parseFloat(m.payout_multiplier) || 0; });

    const { data: bets } = await supabase
        .from('bets')
        .select('*')
        .eq('session_id', sessionId);

    const formatted = cleanNumber.replace(/(\d{3})(\d{4})/, '$1 $2');
    const BET_TYPE_ORDER = ['fijo', 'corridos', 'centena', 'parle'];
    const userResults = new Map();

    for (const bet of bets || []) {
        if (!userResults.has(bet.user_id)) {
            const { data: user } = await supabase
                .from('users')
                .select('usd, cup')
                .eq('telegram_id', bet.user_id)
                .single();

            userResults.set(bet.user_id, {
                beforeUsd: parseFloat(user?.usd) || 0,
                beforeCup: parseFloat(user?.cup) || 0,
                departments: new Map()
            });
        }

        const result = userResults.get(bet.user_id);
        if (!result.departments.has(bet.bet_type)) {
            result.departments.set(bet.bet_type, {
                won: false,
                premioUSD: 0,
                premioCUP: 0
            });
        }

        let premioTotalUSD = 0;
        let premioTotalCUP = 0;
        const items = bet.items || [];

        for (const item of items) {
            const numero = item.numero;
            const multiplicador = multiplierMap[bet.bet_type] || 0;
            let ganado = false;

            switch (bet.bet_type) {
                case 'fijo':
                    if (numero.startsWith('D')) {
                        const digito = numero[1];
                        if (fijo.startsWith(digito)) ganado = true;
                    } else if (numero.startsWith('T')) {
                        const digito = numero[1];
                        if (fijo.endsWith(digito)) ganado = true;
                    } else {
                        if (numero === fijo) ganado = true;
                    }
                    break;
                case 'corridos':
                    if (corridos.includes(numero)) ganado = true;
                    break;
                case 'centena':
                    if (numero.startsWith('D')) {
                        const digito = numero[1];
                        if (centena.startsWith(digito)) ganado = true;
                    } else if (numero.startsWith('T')) {
                        const digito = numero[1];
                        if (centena.endsWith(digito)) ganado = true;
                    } else {
                        if (numero === centena) ganado = true;
                    }
                    break;
                case 'parle':
                    if (normalizedParles.has(normalizeParleValue(numero))) ganado = true;
                    break;
            }

            if (ganado) {
                const itemUsd = itemMontoUsd(item);
                const itemCup = itemMontoCup(item);
                premioTotalUSD += (itemUsd || 0) * multiplicador;
                premioTotalCUP += (itemCup || 0) * multiplicador;
                console.log('[ValGanador] GANÓ', {
                    session: sessionId,
                    winning: formatted,
                    user: bet.user_id,
                    bet_type: bet.bet_type,
                    numero,
                    ganado: true,
                    montoUsd: itemUsd,
                    montoCup: itemCup,
                    corridos,
                    fijo,
                    centena
                });
            } else {
                console.log('[ValGanador] NO ganó', {
                    session: sessionId,
                    winning: formatted,
                    user: bet.user_id,
                    bet_type: bet.bet_type,
                    numero,
                    ganado: false
                });
            }
        }

        if (premioTotalUSD > 0 || premioTotalCUP > 0) {
            const deptResult = result.departments.get(bet.bet_type);
            deptResult.won = true;
            deptResult.premioUSD += premioTotalUSD;
            deptResult.premioCUP += premioTotalCUP;
            result.departments.set(bet.bet_type, deptResult);
            userResults.set(bet.user_id, result);
        }
    }

    for (const [userId, result] of userResults.entries()) {
        let totalPremioUSD = 0;
        let totalPremioCUP = 0;

        for (const deptResult of result.departments.values()) {
            totalPremioUSD += deptResult.premioUSD;
            totalPremioCUP += deptResult.premioCUP;
        }

        if (totalPremioUSD > 0 || totalPremioCUP > 0) {
            // Obtener posible bono y moverlo al saldo principal al ganar
            let bonusMoved = 0;
            try {
                const { data: userRec } = await supabase
                    .from('users')
                    .select('usd, cup, bonus_cup')
                    .eq('telegram_id', userId)
                    .single();

                const beforeUsdVal = parseFloat(userRec?.usd) || 0;
                const beforeCupVal = parseFloat(userRec?.cup) || 0;
                const bonusVal = parseFloat(userRec?.bonus_cup) || 0;

                let newUsd = beforeUsdVal + totalPremioUSD;
                let newCup = beforeCupVal + totalPremioCUP;

                if (bonusVal > 0) {
                    newCup += bonusVal;
                    bonusMoved = bonusVal;
                }

                const updatePayload = { usd: newUsd, cup: newCup, bonus_updated_by_admin: null, updated_at: new Date() };
                if (bonusMoved > 0) updatePayload.bonus_cup = 0;

                await supabase
                    .from('users')
                    .update(updatePayload)
                    .eq('telegram_id', userId);

                // Guardar para notificaciones posteriores
                if (!globalThis.__bonusMovedByUser) globalThis.__bonusMovedByUser = new Map();
                globalThis.__bonusMovedByUser.set(String(userId), bonusMoved);
            } catch (e) {
                console.warn('Error moviendo bono al acreditar premio:', e?.message || e);
                const newUsd = result.beforeUsd + totalPremioUSD;
                const newCup = result.beforeCup + totalPremioCUP;
                await supabase
                    .from('users')
                    .update({ usd: newUsd, cup: newCup, bonus_updated_by_admin: null, updated_at: new Date() })
                    .eq('telegram_id', userId);
            }
        }

        const orderedDepartments = Array.from(result.departments.entries())
            .sort((a, b) => BET_TYPE_ORDER.indexOf(a[0]) - BET_TYPE_ORDER.indexOf(b[0]));

        for (const [betType, deptResult] of orderedDepartments) {
            const typeLabel = formatBetTypeLabel(betType);
            try {
                if (deptResult.won) {
                    const bonusMoved = (globalThis.__bonusMovedByUser && globalThis.__bonusMovedByUser.get(String(userId))) || 0;
                    const bonusMovedMsg = bonusMoved > 0 ? `\n🎁 Tu bono de bienvenida de ${bonusMoved.toFixed(2)} CUP se ha movido a tu saldo principal.` : '';
                    await bot.telegram.sendMessage(userId,
                        `🎉 <b>¡FELICIDADES! Has ganado 🏆</b>\n\n` +
                        `🔢 Número ganador: <code>${formatted}</code>\n` +
                        `🎰 ${regionMap[session.lottery]?.emoji || '🎰'} ${session.lottery} - ${session.time_slot}\n` +
                        `🏷️ Tipo: ${typeLabel}\n` +
                        `💰 Premio: ${deptResult.premioUSD > 0 ? deptResult.premioUSD.toFixed(2) + ' USD' : ''} ${deptResult.premioCUP > 0 ? deptResult.premioCUP.toFixed(2) + ' CUP' : ''}\n` +
                        `✅ El premio ya fue acreditado a tu saldo.${bonusMovedMsg}`,
                        { parse_mode: 'HTML' }
                    );
                } else {
                    await bot.telegram.sendMessage(userId,
                        `🔢 <b>Números ganadores de ${regionMap[session.lottery]?.emoji || '🎰'} ${session.lottery} (${session.date} - ${session.time_slot})</b>\n\n` +
                        `Número: <code>${formatted}</code>\n` +
                        `🏷️ Tipo: ${typeLabel}\n\n` +
                        `😔 No has ganado esta vez. ¡Sigue intentando!`,
                        { parse_mode: 'HTML' }
                    );
                }
            } catch (e) {}
        }
    }

    const formattedBroadcast = cleanNumber.replace(/(\d{3})(\d{4})/, '$1 $2');
    await ensureBotInfo();
    const botName = botInfo?.first_name || '4pu3$t4$Qva®';
    await broadcastToAllUsers(
        `📢 <b>NÚMERO GANADOR PUBLICADO - ${botName} 🇨🇺</b>\n\n` +
        `🎰 ${regionMap[session.lottery]?.emoji || '🎰'} <b>${session.lottery}</b> - Turno <b>${session.time_slot}</b>\n` +
        `📅 Fecha: ${session.date}\n` +
        `🔢 Número: <code>${formattedBroadcast}</code>\n\n` +
        `💬 Revisa tu historial para ver si has ganado. ¡Suerte en la próxima! 🍀`,
        'HTML',
        true
    );

    res.json({ success: true, message: 'Números publicados y premios calculados' });
});

// --- Estado de publicación automática ---
app.get('/api/admin/auto-publish', requireAdmin, async (req, res) => {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'auto_publish_enabled')
        .maybeSingle();

    res.json({ enabled: data?.value === 'true' });
});

app.put('/api/admin/auto-publish', requireAdmin, async (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Falta el campo enabled (boolean)' });

    const { error } = await supabase
        .from('app_config')
        .upsert({ key: 'auto_publish_enabled', value: enabled ? 'true' : 'false' }, { onConflict: 'key' });

    if (error) return res.status(500).json({ error: error.message });

    res.json({ enabled });
});

// ========== NUEVOS ENDPOINTS PARA SOLICITUDES PENDIENTES ==========

// --- Listar solicitudes de depósito pendientes ---
app.get('/api/admin/pending-deposits', requireAdmin, async (req, res) => {
    const { data, error } = await supabase
        .from('deposit_requests')
        .select(`
            id,
            user_id,
            amount,
            currency,
            screenshot_url,
            status,
            created_at,
            users (first_name, username),
            deposit_methods (name, card, confirm)
        `)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const formatted = data.map(d => ({
        id: d.id,
        user_id: d.user_id,
        user_name: d.users?.first_name || 'Desconocido',
        username: d.users?.username,
        amount: d.amount,
        currency: d.currency,
        screenshot_url: d.screenshot_url,
        method_name: d.deposit_methods?.name,
        method_card: d.deposit_methods?.card,
        method_confirm: d.deposit_methods?.confirm,
        created_at: d.created_at
    }));

    res.json(formatted);
});

// --- Aprobar solicitud de depósito ---
app.post('/api/admin/pending-deposits/:id/approve', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { userId } = req.body;

    const { data: request, error: fetchError } = await supabase
        .from('deposit_requests')
        .update({ status: 'approved', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id)
        .eq('status', 'pending')
        .select()
        .single();

    if (fetchError || !request) {
        return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    }

    const currencyNorm = String(request.currency || '').toUpperCase();

    const { data: user } = await supabase
        .from('users')
        .select('cup, usd, bonus_cup')
        .eq('telegram_id', request.user_id)
        .maybeSingle();
    let newCup = parseFloat(user?.cup) || 0;
    let newUsd = parseFloat(user?.usd) || 0;
    let newBonus = parseFloat(user?.bonus_cup) || 0;
    let bonusMovedCup = 0;

    if (currencyNorm === 'CUP') {
        newCup += parseFloat(request.amount);
    } else if (currencyNorm === 'USD') {
        newUsd += parseFloat(request.amount);
    } else {
        const cupAmount = await convertToCUP(parseFloat(request.amount), currencyNorm);
        newCup += cupAmount;
    }

    await supabase
        .from('users')
        .update({ cup: newCup, usd: newUsd, bonus_updated_by_admin: null, updated_at: new Date() })
        .eq('telegram_id', request.user_id);

    const { data: prevApproved } = await supabase
        .from('deposit_requests')
        .select('id')
        .eq('user_id', request.user_id)
        .eq('status', 'approved')
        .neq('id', parseInt(id))
        .limit(1);

    const isFirstDeposit = !(prevApproved && prevApproved.length > 0);

    if (isFirstDeposit && newBonus > 0) {
        newCup += newBonus;
        bonusMovedCup = newBonus;
        await supabase
            .from('users')
            .update({ cup: newCup, bonus_cup: 0, bonus_updated_by_admin: null, updated_at: new Date() })
            .eq('telegram_id', request.user_id);
    }

    res.json({ success: true });
    (async () => {
        try {
            const creditedAmount = currencyNorm === 'USD'
                ? parseFloat(request.amount)
                : await convertToCUP(parseFloat(request.amount), currencyNorm);

            const depositedAmountText = request.amount && /[a-zA-Z]/.test(String(request.amount))
                ? String(request.amount)
                : `${request.amount} ${currencyNorm}`;
            const creditCurrency = currencyNorm === 'USD' ? 'USD' : 'CUP';
            const currencySymbol = creditCurrency === 'USD' ? '💵' : '🇨🇺';
            // Cualquier depósito que no sea en USD (CUP, USDT, TRX, MLC): el monto
            // se acredita en CUP, pero el texto dice "saldo principal" en vez de
            // "saldo CUP".
            const destinationLabel = (currencyNorm !== 'USD') ? 'principal' : creditCurrency;

            let text =
                `✅ <b>Depósito aprobado</b>\n\n` +
                `💰 Monto depositado: ${depositedAmountText}\n` +
                `${currencySymbol} ${Math.round(creditedAmount * 100) / 100 === 1.00 ? 'Se acreditó' : 'Se acreditaron'} ${creditedAmount.toFixed(2)} ${creditCurrency} a tu saldo ${destinationLabel}.\n`;

            if (currencyNorm === 'USD') {
                text += `ℹ️ Con tu saldo USD también puedes transferir en CUP; además retirar en CUP, USDT, TRX o MLC según los métodos disponibles.\n`;
            }

            if (bonusMovedCup > 0) {
                text += `🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
            } else if (isFirstDeposit && newBonus > 0) {
                text += `🎁 Tu bono de bienvenida se ha movido a tu saldo principal.\n`;
            }

            text += `\n\n¡Gracias por confiar en nosotros!`;

            await bot.telegram.sendMessage(request.user_id,
                text,
                { parse_mode: 'HTML' }
            );

            updatePendingNotifications(`deposit_${id}`, `✅ <b>Depósito #${id} aprobado</b> por un administrador.`, userId);
        } catch (e) {}
    })();
});

// --- Rechazar solicitud de depósito ---
app.post('/api/admin/pending-deposits/:id/reject', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { userId } = req.body;

    const { data: request, error: fetchError } = await supabase
        .from('deposit_requests')
        .update({ status: 'rejected', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id)
        .eq('status', 'pending')
        .select()
        .single();

    if (fetchError || !request) {
        return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    }

    res.json({ success: true });
    (async () => {
        try {
            await bot.telegram.sendMessage(
                request.user_id,
                `❌ <b>Depósito rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`,
                { parse_mode: 'HTML' }
            );
        } catch (e) {
            console.error('Error notificando rechazo de depósito:', e);
        }
        updatePendingNotifications(`deposit_${id}`, `❌ <b>Depósito #${id} rechazado</b> por un administrador.`, userId);
    })();
});

// --- Gestor de usuarios (admin) ---
app.get('/api/admin/user/:targetUserId', async (req, res) => {
    const requesterId = parseInt(req.query.userId) || req.verifiedTelegramId;
    if (!requesterId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(requesterId) && !(await hasRole(requesterId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const targetUserId = parseInt(req.params.targetUserId);
    if (isNaN(targetUserId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }

    try {
        // Obtener datos del usuario
        const { data: user, error: userError } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', targetUserId)
            .single();

        if (userError || !user) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        // Obtener últimas 20 apuestas
        const { data: bets } = await supabase
            .from('bets')
            .select('*')
            .eq('user_id', targetUserId)
            .order('placed_at', { ascending: false })
            .limit(20);

        // Depósitos (últimos 20)
        const { data: deposits } = await supabase
            .from('deposit_requests')
            .select('id, amount, currency, status, created_at, method_id, deposit_methods(name)')
            .eq('user_id', targetUserId)
            .order('created_at', { ascending: false })
            .limit(20);

        // Retiros (últimos 20)
        const { data: withdraws } = await supabase
            .from('withdraw_requests')
            .select('id, amount, currency, status, created_at, method_id, withdraw_methods(name)')
            .eq('user_id', targetUserId)
            .order('created_at', { ascending: false })
            .limit(20);

        // Obtener estadísticas de referidos (igual lógica que /api/user/:userId/referrals)
        const { data: referidos } = await supabase
            .from('users')
            .select('telegram_id, first_name, username')
            .eq('ref_by', targetUserId);

        let referralCount = referidos?.length || 0;
        let totalEarnedCUP = 0;
        let referredUsersList = [];

        if (referralCount > 0) {
            // Comisiones generadas
            const { data: comisiones } = await supabase
                .from('bets')
                .select('user_id, commission_amount, commission_currency')
                .eq('referrer_id', targetUserId)
                .gt('commission_amount', 0);

            // Mapa de aportes por referido
            const aportePorUsuario = new Map();
            for (const ref of referidos) {
                const nombre = ref.username
                    ? `@${ref.username}`
                    : (ref.first_name || `ID ${ref.telegram_id}`);
                aportePorUsuario.set(ref.telegram_id, { name: nombre, totalCUP: 0 });
            }

            const tasaUSD = await getExchangeRateUSD();
            for (const com of comisiones || []) {
                const uid = com.user_id;
                const amount = parseFloat(com.commission_amount) || 0;
                const amountCUP =
                    com.commission_currency === 'USD'
                        ? amount * tasaUSD
                        : amount;
                const entry = aportePorUsuario.get(uid);
                if (entry) entry.totalCUP += amountCUP;
            }

            referredUsersList = Array.from(aportePorUsuario.values())
                .sort((a, b) => b.totalCUP - a.totalCUP);

            totalEarnedCUP = referredUsersList.reduce((sum, u) => sum + u.totalCUP, 0);
        }

        let refByName = null;
        if (user.ref_by) {
            const { data: refUser } = await supabase
                .from('users')
                .select('first_name, username')
                .eq('telegram_id', user.ref_by)
                .maybeSingle();
            if (refUser) {
                refByName = refUser.username ? `@${refUser.username}` : refUser.first_name;
            }
        }

        const hasHadPrincipalBalance = !!(
            parseFloat(user.cup) > 0 ||
            parseFloat(user.usd) > 0 ||
            (bets && bets.length > 0) ||
            (deposits && deposits.some(d => d.status === 'approved')) ||
            (withdraws && withdraws.length > 0)
        );

        res.json({
            user: {
                telegram_id: user.telegram_id,
                first_name: user.first_name,
                username: user.username,
                cup: user.cup,
                usd: user.usd,
                bonus_cup: user.bonus_cup,
                ref_by: user.ref_by,
                ref_by_name: refByName,
                created_at: user.created_at,
                is_banned: user.is_banned,
                banned_at: user.banned_at,
                support_muted: !!user.support_muted,
                support_muted_at: user.support_muted_at || null,
                is_superadmin: isAdmin(targetUserId),
                is_staff: await hasAdminRoles(targetUserId),
                bonus_updated_by_admin: !!user.bonus_updated_by_admin,
                hasHadPrincipalBalance,
            },
            bets: bets || [],
            referrals: {
                count: referralCount,
                totalEarnedCUP,
                list: referredUsersList,
            },
            deposits: deposits || [],
            withdraws: withdraws || []
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// --- Listar solicitudes de retiro pendientes ---
app.get('/api/admin/pending-withdraws', requireAdmin, async (req, res) => {
    const { data, error } = await supabase
        .from('withdraw_requests')
        .select(`
            id,
            user_id,
            amount,
            currency,
            account_info,
            status,
            created_at,
            users (first_name, username),
            withdraw_methods (name, card, confirm)
        `)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const formatted = data.map(w => ({
        id: w.id,
        user_id: w.user_id,
        user_name: w.users?.first_name || 'Desconocido',
        username: w.users?.username,
        amount: w.amount,
        currency: w.currency,
        account_info: w.account_info,
        method_name: w.withdraw_methods?.name,
        method_card: w.withdraw_methods?.card,
        method_confirm: w.withdraw_methods?.confirm,
        created_at: w.created_at
    }));

    res.json(formatted);
});

// --- Aprobar solicitud de retiro ---
app.post('/api/admin/pending-withdraws/:id/approve', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { userId } = req.body;

    const { data: request, error: fetchError } = await supabase
        .from('withdraw_requests')
        .select('*')
        .eq('id', id)
        .eq('status', 'pending')
        .single();

    if (fetchError || !request) {
        return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    }

    const user = await getOrCreateUser(request.user_id);
    // Se aprueba con la tasa vigente, igual que al crear la solicitud. Antes se
    // pasaba un "originalRate" = amount/amount_usd, que solo coincide con la
    // tasa CUP/USD en retiros CUP; en MLC/TRX/USDT daba ~1 y valoraba el saldo
    // USD del usuario a ~1 CUP, provocando un falso "saldo insuficiente".
    const debitPlan = await buildRealBalanceDebitPlan(user, parseFloat(request.amount), request.currency);
    if (!debitPlan.ok) {
        return res.status(400).json({ error: debitPlan.errorMessage || '❌ Saldo insuficiente (posible cambio de tasa). Rechace la solicitud.' });
    }

    let newCup = (parseFloat(user.cup) || 0) - debitPlan.cupDebit;
    let newUsd = (parseFloat(user.usd) || 0) - debitPlan.usdDebit;

    await supabase
        .from('withdraw_requests')
        .update({ status: 'approved', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id);

    await supabase
        .from('users')
        .update({ cup: newCup, usd: newUsd, updated_at: new Date() })
        .eq('telegram_id', request.user_id);

    try {
        await bot.telegram.sendMessage(request.user_id,
            `✅ <b>Retiro aprobado</b>\n\n` +
            `💰 Monto retirado: ${request.amount} ${String(request.currency || '').toUpperCase()}\n` +
            `💵 ${(debitPlan.cupDebit === 0 && debitPlan.usdDebit === 1) ? 'Se debitó' : 'Se debitaron'} ${debitPlan.cupDebit.toFixed(2)} CUP y ${debitPlan.usdDebit.toFixed(2)} USD de tu saldo real.\n\n` +
            `📌 En breve los fondos serán enviados a tu cuenta.`,
            { parse_mode: 'HTML' }
        );
    } catch (e) {}

    updatePendingNotifications(`withdraw_${id}`, `✅ <b>Retiro #${id} aprobado</b> por un administrador.`, userId);
    res.json({ success: true });
});

// --- Rechazar solicitud de retiro ---
app.post('/api/admin/pending-withdraws/:id/reject', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { userId } = req.body;

    const { data: request, error: fetchError } = await supabase
        .from('withdraw_requests')
        .update({ status: 'rejected', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id)
        .eq('status', 'pending')
        .select()
        .single();

    if (fetchError || !request) {
        return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    }

    try {
        await bot.telegram.sendMessage(request.user_id,
            `❌ <b>Retiro rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`,
            { parse_mode: 'HTML' }
        );
    } catch (e) {}

    updatePendingNotifications(`withdraw_${id}`, `❌ <b>Retiro #${id} rechazado</b> por un administrador.`, userId);
    res.json({ success: true });
});

// ========== NUEVO: GESTIÓN DE USUARIOS (ADMIN) ==========

const ADMIN_USERS_FIELDS = 'telegram_id, first_name, username, cup, usd, bonus_cup, ref_by, is_banned, banned_at, blocked_at, support_muted';
const ADMIN_USERS_FIELDS_WITH_MUTE_DATE = `${ADMIN_USERS_FIELDS}, support_muted_at`;

// Cachea si la columna users.support_muted_at está disponible para no reintentar
// en cada listado si la migración aún no se ha aplicado.
let supportMutedAtColumn = true;

// PostgREST devuelve code 42703 (undefined_column) cuando el campo no existe.
function isMissingColumnError(error, column) {
    if (!error) return false;
    if (String(error.code || '') === '42703') return true;
    const msg = String(error.message || '').toLowerCase();
    return msg.includes(String(column).toLowerCase()) && msg.includes('does not exist');
}

// Obtener todos los usuarios (admin o user_manager) con campos extra para filtros
app.get('/api/admin/users', async (req, res) => {
    const userId = req.verifiedTelegramId || req.query.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    try {
        // 1. Obtener todos los usuarios (incluyendo ref_by)
        let users = null;
        const listRes = await supabase
            .from('users')
            .select(supportMutedAtColumn ? ADMIN_USERS_FIELDS_WITH_MUTE_DATE : ADMIN_USERS_FIELDS)
            .order('first_name', { ascending: true });

        if (listRes.error) {
            if (!supportMutedAtColumn || !isMissingColumnError(listRes.error, 'support_muted_at')) {
                return res.status(500).json({ error: listRes.error.message });
            }
            supportMutedAtColumn = false;
            console.warn('users.support_muted_at no existe: se omite la fecha de último silencio. Ejecuta: ALTER TABLE users ADD COLUMN support_muted_at timestamptz;');
            const retry = await supabase
                .from('users')
                .select(ADMIN_USERS_FIELDS)
                .order('first_name', { ascending: true });
            if (retry.error) {
                return res.status(500).json({ error: retry.error.message });
            }
            users = retry.data;
        } else {
            users = listRes.data;
        }

        // 2. Obtener IDs de usuarios que tienen al menos una apuesta
        const { data: betsData } = await supabase
            .from('bets')
            .select('user_id');

        const usersWithBets = new Set((betsData || []).map(b => b.user_id));

        // 3. Contar referidos por cada referrer
        const { data: referrals } = await supabase
            .from('users')
            .select('ref_by');
        const referralCounts = new Map();
        (referrals || []).forEach(r => {
            if (r.ref_by) {
                referralCounts.set(r.ref_by, (referralCounts.get(r.ref_by) || 0) + 1);
            }
        });

        // 4. Pre-computar qué usuarios tienen roles de admin (para evitar async en map)
        await ensureRolesCache();
        const adminRoleUserIds = new Set([
            ...rolesCache.depositApprovers,
            ...rolesCache.withdrawApprovers,
            ...rolesCache.scheduleManagers,
            ...rolesCache.userManagers,
            ...rolesCache.userDeleters,
            ...rolesCache.activitySelf
        ]);

        // 5. Construir respuesta con los campos extra
        const enrichedUsers = (users || []).map(u => ({
            telegram_id: u.telegram_id,
            first_name: u.first_name,
            username: u.username,
            cup: u.cup,
            usd: u.usd,
            bonus_cup: u.bonus_cup,
            is_referred: !!u.ref_by,
            has_bets: usersWithBets.has(u.telegram_id),
            referral_count: referralCounts.get(u.telegram_id) || 0,
            is_banned: !!u.is_banned,
            banned_at: u.banned_at,
            blocked_at: u.blocked_at,
            has_blocked_bot: !!u.blocked_at,
            is_muted: !!u.support_muted,
            support_muted_at: u.support_muted_at || null,
            is_superadmin: isAdmin(u.telegram_id),
            is_staff: adminRoleUserIds.has(u.telegram_id)
        }));

        res.json(enrichedUsers);
    } catch (e) {
        console.error('Error obteniendo usuarios:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Editar saldo de un usuario (admin o user_manager)
app.put('/api/admin/users/:telegramId/balance', async (req, res) => {
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }

    let { cup, usd, bonus_cup } = req.body;
    cup = parseFloat(cup) || 0;
    usd = parseFloat(usd) || 0;
    bonus_cup = parseFloat(bonus_cup) || 0;

    if (cup < 0 || usd < 0 || bonus_cup < 0) {
        return res.status(400).json({ error: 'Los saldos no pueden ser negativos' });
    }

    try {
        // Obtener usuario actual para verificar migración del bono
        const { data: user, error: userError } = await supabase
            .from('users')
            .select('cup, usd, bonus_cup')
            .eq('telegram_id', telegramId)
            .single();

        if (userError || !user) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        const oldCupVal = parseFloat(user.cup) || 0;
        const oldUsdVal = parseFloat(user.usd) || 0;
        const oldBonusVal = parseFloat(user.bonus_cup) || 0;

        // Verificar si los valores son iguales a los actuales
        if (cup === oldCupVal && usd === oldUsdVal && bonus_cup === oldBonusVal) {
            return res.status(400).json({ error: 'Estos valores ya están registrados.' });
        }

        const _diffCup = cup - oldCupVal;
        const _diffUsd = usd - oldUsdVal;

        // Validar: no agregar bono a usuario con saldo principal
        if (bonus_cup > oldBonusVal && (oldCupVal > 0 || oldUsdVal > 0)) {
            const razon = oldCupVal > 0 && oldUsdVal > 0 ? 'saldo principal y USD'
                : oldCupVal > 0 ? 'saldo principal'
                : 'saldo USD';
            return res.status(400).json({ error: `❌ Usuario con ${razon}. No es posible asignarle bonificación.` });
        }

        // Validar: usuario con bono necesita mínimo de depósito para agregar CUP/USD
        if (oldBonusVal > 0) {
            const minDepCUP = await getMinDepositCUP();
            const minDepUSD = await getMinDepositUSD();
            if (_diffCup > 0.001 && _diffCup < minDepCUP) {
                return res.status(400).json({ error: `❌ El monto mínimo para agregar CUP a un usuario con bonificación es ${minDepCUP.toFixed(2)} CUP.` });
            }
            if (_diffUsd > 0.001 && _diffUsd < minDepUSD) {
                return res.status(400).json({ error: `❌ El monto mínimo para agregar USD a un usuario con bonificación es ${minDepUSD.toFixed(2)} USD.` });
            }
        }

        // Lógica de migración de bono
        const minDepositCUP = await getMinDepositCUP();
        const minDepositUSD = await getMinDepositUSD();
        const rateUSD = await getExchangeRateUSD();
        const totalEquivalentCUP = cup + (usd * rateUSD) + bonus_cup;

        let finalCup = cup;
        let finalUsd = usd;
        let finalBonus = bonus_cup;

        let existingBonusMigrated = false;

        // Si el usuario tiene bono existente y admin agrega saldo principal >= mínimo, migrar bono
        if (oldBonusVal > 0) {
            const addedCup = cup - oldCupVal;
            const addedUsd = usd - oldUsdVal;
            const addingEnoughCup = addedCup >= minDepositCUP - 0.001 && addedCup > 0.001;
            const addingEnoughUsd = addedUsd >= minDepositUSD - 0.001 && addedUsd > 0.001;
            if (addingEnoughCup || addingEnoughUsd) {
                finalCup += oldBonusVal;
                finalBonus = 0;
                existingBonusMigrated = true;
            }
        }

        // Si el admin asignó un bono nuevo y cumple el umbral, migrar a CUP
        if (!existingBonusMigrated && bonus_cup > 0 && totalEquivalentCUP >= minDepositCUP - 0.001) {
            finalCup += bonus_cup;
            finalBonus = 0;
        }

        const updatePayload = {
            cup: finalCup,
            usd: finalUsd,
            bonus_cup: finalBonus,
            updated_at: new Date()
        };

        if (finalCup > 0 || finalUsd > 0) {
            updatePayload.bonus_updated_by_admin = null;
        } else if (oldCupVal === 0 && oldUsdVal === 0 && oldBonusVal > 0 && bonus_cup === 0) {
            updatePayload.bonus_updated_by_admin = new Date();
        } else if (finalCup === 0 && finalUsd === 0 && (oldCupVal > 0 || oldUsdVal > 0)) {
            updatePayload.bonus_updated_by_admin = null;
        }

        const { error: updateError } = await supabase
            .from('users')
            .update(updatePayload)
            .eq('telegram_id', telegramId);

        if (updateError) {
            return res.status(500).json({ error: updateError.message });
        }

        // ========== NOTIFICACIONES AL USUARIO ==========
        const oldCup = parseFloat(user.cup) || 0;
        const oldUsd = parseFloat(user.usd) || 0;
        const oldBonus = parseFloat(user.bonus_cup) || 0;

        const adminHeader = `<b>${escapeHTML(botInfo.first_name || botInfo.username || '4pu3$t4$ Qva®')}</b> — ADMIN:\n\n`;

        // Diferencia de lo que el admin realmente solicitó (antes de migración)
        const diffCupReq = cup - oldCup;
        const diffUsdReq = usd - oldUsd;
        const diffBonusReq = bonus_cup - oldBonus;
        const adminAddedBonus = diffBonusReq > 0.001;
        const bonusMigrated = (adminAddedBonus && finalBonus === 0) || existingBonusMigrated;

        const amountEsSingular = (diff) => {
            const amt = Math.abs(diff);
            return amt > 0.001 && Math.round(amt * 100) / 100 === 1.00;
        };
        const verbForm = (diff, esRestTotal, sumSingular, sumPlural, totalSingularEl, totalPluralLos) => {
            const esSingular = amountEsSingular(diff);
            if (diff > 0) return esSingular ? sumSingular : sumPlural;
            if (esRestTotal) return esSingular ? totalSingularEl : totalPluralLos;
            return esSingular ? 'restado' : 'restados';
        };

        // 1. Si el admin añadió bono y migró a CUP
        if (bonusMigrated) {
            const cupUsdParts = [];
            if (Math.abs(diffCupReq) > 0.001) {
                const esRestaTotal = diffCupReq < 0 && Math.abs(Math.abs(diffCupReq) - oldCup) < 0.001;
                const verbo = verbForm(diffCupReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
                const prep = diffCupReq > 0 ? 'a' : 'de';
                cupUsdParts.push(`${verbo} ${Math.abs(diffCupReq).toFixed(2)} CUP ${prep} tu saldo principal`);
            }
            if (Math.abs(diffUsdReq) > 0.001) {
                const esRestaTotal = diffUsdReq < 0 && Math.abs(Math.abs(diffUsdReq) - oldUsd) < 0.001;
                const verbo = verbForm(diffUsdReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
                const prep = diffUsdReq > 0 ? 'a' : 'de';
                cupUsdParts.push(`${verbo} ${Math.abs(diffUsdReq).toFixed(2)} USD ${prep} tu saldo USD`);
            }

            let msg;
            if (cupUsdParts.length > 0) {
                const movido = Math.abs(diffUsdReq) <= 0.001 ? 'al mismo' : 'a tu saldo principal';
                const prefix = cupUsdParts.length > 1 ? (amountEsSingular(diffCupReq) ? 'Ha sido' : 'Han sido') : (amountEsSingular(diffCupReq) || amountEsSingular(diffUsdReq) ? 'Ha sido' : 'Han sido');
                msg = `⚠️ ${prefix} ${cupUsdParts.join(' y ')}. Tu bono de bienvenida actual se ha movido ${movido}.`;
            } else {
                const esRestaTotal = diffBonusReq < 0 && Math.abs(Math.abs(diffBonusReq) - oldBonus) < 0.001;
                const verbo = verbForm(diffBonusReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
                const prep = diffBonusReq > 0 ? 'a' : 'de';
                const prefix = amountEsSingular(diffBonusReq) ? 'Ha sido' : 'Han sido';
                msg = `⚠️ ${prefix} ${verbo} ${Math.abs(diffBonusReq).toFixed(2)} CUP ${prep} tu bono de bienvenida actual, este se ha movido a tu saldo principal.`;
            }

            try {
                await bot.telegram.sendMessage(telegramId,
                    adminHeader + msg + ` Si crees que esto es incorrecto, por favor, contáctanos.`,
                    { parse_mode: 'HTML' }
                );
            } catch (e) {}
        }
        // 2. Cambio en el bono (aumento o reducción) que NO migró
        else if (Math.abs(diffBonusReq) > 0.001) {
            const esRestaTotal = diffBonusReq < 0 && Math.abs(Math.abs(diffBonusReq) - oldBonus) < 0.001;
            const verbo = verbForm(diffBonusReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
            const prep = diffBonusReq > 0 ? 'a' : 'de';
            const prefix = amountEsSingular(diffBonusReq) ? 'Ha sido' : 'Han sido';
            try {
                await bot.telegram.sendMessage(telegramId,
                    adminHeader + `⚠️ ${prefix} ${verbo} ${Math.abs(diffBonusReq).toFixed(2)} CUP ${prep} tu bono de bienvenida actual. Si crees que esto es incorrecto, por favor, contáctanos.`,
                    { parse_mode: 'HTML' }
                );
            } catch (e) {}
        }

        // 3. Cambios en CUP o USD (solo si NO hubo migración de bono, para evitar redundancia)
        if (!bonusMigrated && (Math.abs(diffCupReq) > 0.001 || Math.abs(diffUsdReq) > 0.001)) {
            const partes = [];
            if (Math.abs(diffCupReq) > 0.001) {
                const esRestaTotal = diffCupReq < 0 && Math.abs(Math.abs(diffCupReq) - oldCup) < 0.001;
                const verbo = verbForm(diffCupReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
                const prep = diffCupReq > 0 ? 'a' : 'de';
                partes.push(`${verbo} ${Math.abs(diffCupReq).toFixed(2)} CUP ${prep} tu saldo principal`);
            }
            if (Math.abs(diffUsdReq) > 0.001) {
                const esRestaTotal = diffUsdReq < 0 && Math.abs(Math.abs(diffUsdReq) - oldUsd) < 0.001;
                const verbo = verbForm(diffUsdReq, esRestaTotal, 'sumado', 'sumados', 'restado el', 'restados los');
                const prep = diffUsdReq > 0 ? 'a' : 'de';
                partes.push(`${verbo} ${Math.abs(diffUsdReq).toFixed(2)} USD ${prep} tu saldo USD`);
            }

            const prefix = partes.length > 1 ? (amountEsSingular(diffCupReq) ? 'Ha sido' : 'Han sido') : (amountEsSingular(diffCupReq) || amountEsSingular(diffUsdReq) ? 'Ha sido' : 'Han sido');
            const mensaje = adminHeader + `⚠️ ${prefix} ${partes.join(' y ')}. Si crees que esto es incorrecto, por favor, contáctanos.`;
            try {
                await bot.telegram.sendMessage(telegramId, mensaje, { parse_mode: 'HTML' });
            } catch (e) {}
        }

        res.json({ success: true, cup: finalCup, usd: finalUsd, bonus_cup: finalBonus });
    } catch (e) {
        console.error('Error editando balance de usuario:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Banear usuario permanentemente
app.post('/api/admin/users/:telegramId/ban', async (req, res) => {
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    if (Number(userId) === telegramId) {
        return res.status(400).json({ error: 'No se pudo banear al usuario' });
    }
    if (isAdmin(telegramId)) {
        return res.status(400).json({ error: 'No se pudo banear al usuario' });
    }
    if (!isAdmin(userId) && await hasAdminRoles(telegramId)) {
        return res.status(400).json({ error: 'No se pudo banear al usuario' });
    }

    try {
        const { data, error } = await supabase
            .from('users')
            .update({ is_banned: true, banned_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('telegram_id', telegramId)
            .select();

        if (error) {
            return res.status(500).json({ error: 'No se pudo banear al usuario. Verifica que la columna is_banned y banned_at existan en la tabla users.' });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        res.json({ success: true });

        const bannedUser = data[0];
        if (bannedUser) {
            bot.telegram.sendMessage(telegramId,
                `🚫 Tu cuenta ha sido baneada.`,
                { parse_mode: 'HTML' }
            ).catch(e => console.error('Error notificando al usuario baneado:', e));
        }
        if (bannedUser && bannedUser.ref_by) {
            const referrerId = bannedUser.ref_by;
            const userName = bannedUser.first_name || bannedUser.username || 'Usuario';
            bot.telegram.sendMessage(referrerId,
                `⚠️ Tu referido ${escapeHTML(userName)} acaba de ser baneado. Lo sentimos, en su condición no podrá enviarte referencias.`,
                { parse_mode: 'HTML' }
            ).catch(e => console.error('Error notificando al referidor:', e));
        }
    } catch (e) {
        console.error('Error baneando usuario:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Desbanear usuario
app.post('/api/admin/users/:telegramId/unban', async (req, res) => {
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    if (isAdmin(telegramId)) {
        return res.status(400).json({ error: 'No se pudo desbanear al usuario' });
    }
    if (!isAdmin(userId) && await hasAdminRoles(telegramId)) {
        return res.status(400).json({ error: 'No se pudo desbanear al usuario' });
    }

    try {
        const { data: userBefore } = await supabase
            .from('users')
            .select('ref_by, first_name, username')
            .eq('telegram_id', telegramId)
            .single();

        const { data, error } = await supabase
            .from('users')
            .update({ is_banned: false, banned_at: null, updated_at: new Date().toISOString() })
            .eq('telegram_id', telegramId)
            .select();

        if (error) {
            return res.status(500).json({ error: 'No se pudo desbanear al usuario.' });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        res.json({ success: true });

        bot.telegram.sendMessage(telegramId,
            `✅ Tu cuenta ha sido desbaneada.`,
            { parse_mode: 'HTML' }
        ).catch(e => console.error('Error notificando al usuario desbaneado:', e));

        if (userBefore && userBefore.ref_by) {
            const referrerId = userBefore.ref_by;
            const userName = userBefore.first_name || userBefore.username || 'Usuario';
            bot.telegram.sendMessage(referrerId,
                `ℹ️ Tu referido ${escapeHTML(userName)} acaba de ser desbaneado. Ya podrá enviarte sus referencias.`,
                { parse_mode: 'HTML' }
            ).catch(e => console.error('Error notificando al referidor:', e));
        }
    } catch (e) {
        console.error('Error desbaneando usuario:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Silenciar/desilenciar el soporte de un usuario desde el panel web
app.post('/api/admin/users/:telegramId/support-mute', async (req, res) => {
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    if (Number(userId) === telegramId) {
        return res.status(400).json({ error: 'No se pudo cambiar el acceso al soporte' });
    }
    if (isAdmin(telegramId)) {
        return res.status(400).json({ error: 'No se pudo cambiar el acceso al soporte' });
    }
    if (!isAdmin(userId) && await hasAdminRoles(telegramId)) {
        return res.status(400).json({ error: 'No se pudo cambiar el acceso al soporte' });
    }

    try {
        const { data: targetUser } = await supabase
            .from('users')
            .select('support_muted')
            .eq('telegram_id', telegramId)
            .maybeSingle();

        const currentlyMuted = !!targetUser?.support_muted;
        const newMuted = !currentlyMuted;

        let muteResult;
        if (typeof bot?.setSupportMute === 'function') {
            muteResult = await bot.setSupportMute(telegramId, newMuted);
        } else {
            console.warn('bot.setSupportMute no disponible: se aplica el silencio sin fecha de último silencio.');
            const legacy = await supabase
                .from('users')
                .update({ support_muted: newMuted, updated_at: new Date().toISOString() })
                .eq('telegram_id', telegramId)
                .select();
            muteResult = legacy.error
                ? { success: false, error: legacy.error }
                : { success: true, data: legacy.data };
        }

        const data = muteResult.data;

        if (!muteResult.success) {
            return res.status(500).json({ error: 'No se pudo cambiar el acceso al soporte.' });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        res.json({
            success: true,
            support_muted: newMuted,
            support_muted_at: data[0]?.support_muted_at || null
        });

        bot.telegram.sendMessage(telegramId,
            newMuted ? '⛔ Sin acceso al soporte.' : '✅ Con acceso al soporte.',
            { parse_mode: 'HTML' }
        ).catch(e => console.error('Error notificando mute de soporte:', e));

        // Sincronizar en tiempo real los botones de TODAS las notificaciones de
        // soporte del usuario en TODOS los admins (misma cascada que el bot).
        if (bot?.cascadeSupportMuteUi) {
            await bot.cascadeSupportMuteUi(telegramId, newMuted, null).catch(e =>
                console.error('Error sincronizando botones de soporte:', e)
            );
        }
    } catch (e) {
        console.error('Error cambiando mute de soporte:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});
app.post('/api/admin/users/:telegramId/reset', async (req, res) => {
    const userId = req.verifiedTelegramId || req.body.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_deleter'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    if (Number(userId) === telegramId) {
        return res.status(400).json({ error: 'No se pudo eliminar al usuario' });
    }
    if (isAdmin(telegramId)) {
        return res.status(400).json({ error: 'No se pudo eliminar al usuario' });
    }
    if (!isAdmin(userId) && await hasAdminRoles(telegramId)) {
        return res.status(400).json({ error: 'No se pudo eliminar al usuario' });
    }
    try {
        const { data: user, error: findError } = await supabase
            .from('users')
            .select('telegram_id, first_name, username, ref_by, cup, usd, bonus_cup')
            .eq('telegram_id', telegramId)
            .maybeSingle();

        if (findError || !user) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        const userRefBy = user.ref_by;
        const userFirstName = user.first_name;
        const userUsername = user.username;

        const [depositsRes, withdrawalsRes] = await Promise.all([
            supabase.from('deposit_requests').select('id, amount, currency, status, created_at, processed_at, processed_by').eq('user_id', telegramId).order('created_at', { ascending: false }),
            supabase.from('withdraw_requests').select('id, amount, currency, account_info, status, created_at, processed_at, processed_by').eq('user_id', telegramId).order('created_at', { ascending: false })
        ]);

        let deductionData = null;
        if (userRefBy) {
            try {
                const referralRate = await getReferralCommissionRate();
                const { data: openSessions } = await supabase
                    .from('lottery_sessions')
                    .select('id')
                    .eq('status', 'open');
                const openSessionIds = (openSessions || []).map(s => s.id);
                if (openSessionIds.length > 0) {
                    const { data: activeBets } = await supabase
                        .from('bets')
                        .select('cost_cup, cost_usd, referrer_bonus_before')
                        .eq('user_id', telegramId)
                        .in('session_id', openSessionIds);
                    const activeBetCount = activeBets ? activeBets.length : 0;
                    if (activeBetCount > 0) {
                        const usdRate = await getExchangeRateUSD();
                        let totalBetCUP = 0;
                        let totalBonusMigrated = 0;
                        for (const bet of activeBets) {
                            totalBetCUP += (parseFloat(bet.cost_cup) || 0) + (parseFloat(bet.cost_usd) || 0) * usdRate;
                            totalBonusMigrated += (parseFloat(bet.referrer_bonus_before) || 0);
                        }
                        const deduction = totalBetCUP * referralRate;
                        if (deduction > 0) {
                            deductionData = { referrerId: userRefBy, deduction, totalBonusMigrated, referralRate, activeBetCount };
                        }
                    }
                }
            } catch (e) {
                console.error('Error calculando deducción por referido eliminado:', e);
            }
        }

        await supabase.from('bets').delete().eq('user_id', telegramId);
        await supabase.from('deposit_requests').delete().eq('user_id', telegramId);
        await supabase.from('withdraw_requests').delete().eq('user_id', telegramId);
        await supabase.from('admin_roles').delete().eq('telegram_id', telegramId);

        // Refrescar ambos caches después de eliminar admin_roles
        try {
            await refreshRolesCache();
            if (bot && typeof bot.refreshBotRolesCache === 'function') {
                await bot.refreshBotRolesCache();
            }
        } catch (e) {
            console.error('Error refrescando caches tras eliminar admin_roles:', e);
        }

        // Respaldo en deleted_users ANTES de eliminar: la webapp detecta a los
        // eliminados por una eliminación VIGENTE en esta tabla (restored_at nulo),
        // así que si el respaldo falla se aborta el borrado. El upsert sobreescribe
        // los datos dejando solo los de la última eliminación; restored_at vuelve
        // a nulo para que la nueva eliminación sea vigente desde ya.
        try {
            const { error: insErr } = await supabase.from('deleted_users').upsert({
                telegram_id: user.telegram_id,
                first_name: user.first_name,
                username: user.username,
                cup: user.cup,
                usd: user.usd,
                bonus_cup: user.bonus_cup,
                ref_by: user.ref_by,
                deleted_at: new Date(),
                deleted_by: userId,
                deposits_history: JSON.stringify(depositsRes.data || []),
                withdrawals_history: JSON.stringify(withdrawalsRes.data || []),
                restored_at: null
            });
            if (insErr) {
                console.error('Error guardando en deleted_users:', insErr);
                return res.status(500).json({ error: 'No se pudo eliminar al usuario (falló el respaldo).' });
            }
        } catch (e) {
            console.error('Error guardando en deleted_users:', e);
            return res.status(500).json({ error: 'No se pudo eliminar al usuario (falló el respaldo).' });
        }

        // Desvincular referidos antes de eliminar
        await supabase.from('users').update({ ref_by: null }).eq('ref_by', telegramId);

        const { error: deleteError } = await supabase
            .from('users')
            .delete()
            .eq('telegram_id', telegramId);

        if (deleteError) {
            console.error('Error eliminando usuario de la DB:', deleteError);
            // Compensación: el usuario sigue activo, marcar restored_at para que
            // no quede bloqueado por una eliminación que nunca se completó.
            try {
                await supabase.from('deleted_users').update({ restored_at: new Date() }).eq('telegram_id', telegramId);
            } catch (compErr) {
                console.error('Error compensando restored_at tras fallo de borrado:', compErr);
            }
            return res.status(500).json({ error: 'No se pudo eliminar al usuario.' });
        }

        res.json({ success: true, message: 'Usuario eliminado. Podrá registrarse de nuevo como nuevo usuario.' });

        if (deductionData) {
            (async () => {
                try {
                    const { referrerId, deduction, totalBonusMigrated, referralRate, activeBetCount } = deductionData;
                    const userName = userFirstName || userUsername || 'Usuario';

                    const { data: referrer } = await supabase
                        .from('users')
                        .select('cup, bonus_cup')
                        .eq('telegram_id', referrerId)
                        .single();

                    if (referrer) {
                        let cup = parseFloat(referrer.cup) || 0;
                        let bonus = parseFloat(referrer.bonus_cup) || 0;
                        const deductedFromBonus = cup <= 0;

                        if (cup >= deduction) {
                            cup -= deduction;
                        } else {
                            bonus = Math.max(0, bonus - (deduction - cup));
                            cup = 0;
                        }

                        await supabase
                            .from('users')
                            .update({ cup, bonus_cup: bonus, updated_at: new Date() })
                            .eq('telegram_id', referrerId);

                        if (totalBonusMigrated > 0 && !await userHasApprovedDeposit(referrerId)) {
                            const minDepCUP = await getMinDepositCUP();
                            if (cup < minDepCUP && bonus === 0) {
                                const toReturn = Math.min(cup, totalBonusMigrated);
                                if (toReturn > 0) {
                                    await supabase
                                        .from('users')
                                        .update({ cup: cup - toReturn, bonus_cup: bonus + toReturn, updated_at: new Date() })
                                        .eq('telegram_id', referrerId);
                                }
                            }
                        }

                        const percent = Number.isInteger(referralRate * 100) ? (referralRate * 100).toString() : (referralRate * 100).toFixed(2);
                        const pluralSuffix = activeBetCount > 1 ? 's' : '';
                        const balanceWord = deductedFromBonus ? 'bono' : 'saldo';
                        await bot.telegram.sendMessage(referrerId,
                            `⚠️ Tu referido ${escapeHTML(userName)} acaba de ser eliminado. Ha sido restado de tu ${balanceWord} actual el ${percent}% del monto apostado en su${pluralSuffix ? 's' : ''} jugada${pluralSuffix} activa${pluralSuffix}.`,
                            { parse_mode: 'HTML' }
                        ).catch(e => console.error('Error notificando al referidor:', e));
                    }
                } catch (e) {
                    console.error('Error al procesar deducción por referido eliminado:', e);
                }
            })();
        } else if (userRefBy) {
            (async () => {
                try {
                    const userName = userFirstName || userUsername || 'Usuario';
                    await bot.telegram.sendMessage(userRefBy,
                        `⚠️ Tu referido ${escapeHTML(userName)} acaba de ser eliminado. Lo sentimos, ya no podrá enviarte referencias.`,
                        { parse_mode: 'HTML' }
                    ).catch(e => console.error('Error notificando al referidor:', e));
                } catch (e) {
                    console.error('Error notificando eliminación sin jugadas:', e);
                }
            })();
        }
    } catch (e) {
        console.error('Error eliminando usuario:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Enviar mensaje directo a un usuario (admin o user_manager)
app.post('/api/admin/users/:telegramId/send-message', async (req, res) => {
    const requesterId = req.verifiedTelegramId;
    if (!requesterId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(requesterId) && !(await hasRole(requesterId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const targetUserId = parseInt(req.params.telegramId);
    if (isNaN(targetUserId)) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    const { message } = req.body;
    if (!message || !message.trim()) {
        return res.status(400).json({ error: 'El mensaje no puede estar vacío' });
    }
    try {
        const escapedMessage = escapeHTML(message.trim());
        const botName = botInfo?.first_name || botInfo?.username || '4pu3$t4$ Qva®';
        const header = `<b>${escapeHTML(botName)}</b> — ADMIN:\n\n`;
        await bot.telegram.sendMessage(targetUserId, header + escapedMessage, { parse_mode: 'HTML' });

        if (!isAdmin(requesterId)) {
            const { data: senderData } = await supabase.from('users').select('first_name, username').eq('telegram_id', requesterId).single();
            const { data: targetData } = await supabase.from('users').select('first_name, username').eq('telegram_id', targetUserId).maybeSingle();
            const responderName = senderData?.username ? `@${escapeHTML(senderData.username)}` : `${escapeHTML(senderData?.first_name || 'Sub-Admin')} (${requesterId})`;
            const targetName = targetData?.first_name || `ID ${targetUserId}`;
            const targetUsername = targetData?.username ? ` @${escapeHTML(targetData.username)}` : '';
            for (const adminId of ADMIN_IDS) {
                try {
                    await bot.telegram.sendMessage(adminId,
                        `✉️ <b>Mensaje de Sub-Admin ${responderName}</b>\n\n👤 <b>Para:</b> ${escapeHTML(targetName)}${targetUsername} (${targetUserId})\n\n━━━━━━━━━━━━━━━\n📨 ${escapedMessage}`,
                        { parse_mode: 'HTML' }
                    );
                } catch (e) {
                    console.warn(`[AdminDirectMsg] Error notificando a superadmin ${adminId}:`, e.message);
                }
            }
        }

        res.json({ success: true });
    } catch (e) {
        console.error('[AdminDirectMsg] Error enviando mensaje a', targetUserId, ':', e.message);
        res.status(500).json({ error: 'No se pudo enviar el mensaje. El usuario podría haber bloqueado el bot.' });
    }
});

// ========== ENVÍO DE ADJUNTOS POR ADMIN (S1-S3) ==========

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeAttachmentFilename(originalname, index) {
    let name = String(originalname || '');
    try {
        // Algunos clientes envían el nombre en UTF-8 interpretado como latin1.
        if (/[ÃÂÐÑðÿ]/.test(name)) {
            const fixed = Buffer.from(name, 'latin1').toString('utf8');
            if (fixed && !fixed.includes('\uFFFD')) name = fixed;
        }
    } catch (e) {}
    name = name
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 128);
    return name || `archivo-${index + 1}`;
}

function parseAdminFiles(req, res) {
    req.adminUploadBytes = 0;
    return new Promise((resolve, reject) => {
        uploadAdminFilesArray(req, res, (err) => err ? reject(err) : resolve());
    });
}

function respondAdminFileError(err, res) {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'El archivo supera el límite (20 MB)' });
    if (err?.code === 'LIMIT_TOTAL_SIZE') return res.status(413).json({ error: 'El total de archivos supera el límite (50 MB)' });
    if (err?.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Máximo 5 archivos' });
    return res.status(400).json({ error: 'No se pudieron procesar los archivos' });
}

function isTerminalRecipientError(err) {
    const desc = String(err?.description || err?.response?.description || err?.message || '').toLowerCase();
    return /blocked by the user|bot was blocked|user is deactivated|chat not found|chat_id is invalid|bot was kicked/.test(desc);
}

function isRateLimitError(err) {
    const desc = String(err?.description || err?.message || '');
    return err?.code === 429 || err?.response?.statusCode === 429 ||
        (err?.parameters != null && Number(err.parameters.retry_after) >= 0 && /too many requests/i.test(desc));
}

function isInvalidFileError(err) {
    const desc = String(err?.description || err?.message || '').toLowerCase();
    return /photo_invalid_dimensions|invalid.*file|file.*invalid|unsupported.*file/.test(desc);
}

function describeAdminFileError(err) {
    if (isTerminalRecipientError(err)) return 'El usuario bloqueó el bot o el chat no está disponible';
    if (isRateLimitError(err)) return 'Telegram limitó el envío (429)';
    if (isInvalidFileError(err)) return 'El archivo no es válido para Telegram';
    return String(err?.description || err?.message || 'Error desconocido').slice(0, 200);
}

async function sendAdminFileWithRetry(sendFn) {
    try {
        return await sendFn();
    } catch (err) {
        if (!isRateLimitError(err)) throw err;
        const retryAfter = Number(err?.parameters?.retry_after);
        const waitMs = Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 0) * 1000, 5000) : 0;
        if (waitMs > 0) await sleep(waitMs);
        return await sendFn(); // una sola vez
    }
}

// Enviar uno o varios archivos a un usuario (admin o user_manager)
app.post('/api/admin/users/:telegramId/send-file', async (req, res) => {
    const requesterId = req.verifiedTelegramId;
    if (!requesterId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(requesterId) && !(await hasRole(requesterId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const targetUserId = parseInt(req.params.telegramId, 10);
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: 'ID de usuario inválido' });
    }
    // Antes de parsear el multipart: no hay punto de envío sin bot disponible.
    if (!bot?.telegram) return res.status(503).json({ error: 'Bot no disponible' });

    let files;
    try {
        await parseAdminFiles(req, res);
        files = req.files || [];
    } catch (err) {
        console.warn('[AdminSendFile] Error parseando archivos:', err?.code || err?.message);
        return respondAdminFileError(err, res);
    }

    if (!files.length) return res.status(400).json({ error: 'Debes adjuntar al menos un archivo' });
    const totalBytes = files.reduce((sum, f) => sum + (f.buffer?.length || 0), 0);
    if (totalBytes > MAX_TOTAL_BYTES) {
        return res.status(413).json({ error: 'El total de archivos supera el límite (50 MB)' });
    }

    const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const botName = botInfo?.first_name || botInfo?.username || '4pu3$t4$ Qva®';
    const header = `<b>${escapeHTML(botName)}</b> — ADMIN:\n\n`;
    const captionText = rawMessage ? header + escapeHTML(rawMessage) : '';
    if (captionText.length > 4096) return res.status(400).json({ error: 'El mensaje es demasiado largo' });

    const useCaption = !!captionText && captionText.length <= 1024;
    const results = [];
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let textSent = false;
    let textFailed = false;
    let terminalError = null;
    let rateLimitError = null;
    let invalidFileError = null;
    let firstError = null;
    let stopped = false;

    const noteError = (err) => {
        if (!firstError) firstError = describeAdminFileError(err);
        if (isTerminalRecipientError(err)) terminalError = err;
        else if (isRateLimitError(err)) rateLimitError = err;
        else if (isInvalidFileError(err)) invalidFileError = err;
    };

    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const filename = sanitizeAttachmentFilename(file.originalname, i);
        const size = file.buffer?.length || 0;
        const asPhoto = /^image\//i.test(file.mimetype || '') && size <= PHOTO_LIMIT;
        const kind = asPhoto ? 'photo' : 'document';

        if (stopped) {
            results.push({ index: i, filename, kind, ok: false, error: 'Envío detenido: destinatario no disponible' });
            skipped++;
            continue;
        }

        const extra = { parse_mode: 'HTML', protect_content: true };
        if (useCaption && i === 0) extra.caption = captionText;

        try {
            const payload = { source: file.buffer, filename };
            await sendAdminFileWithRetry(() => asPhoto
                ? bot.telegram.sendPhoto(targetUserId, payload, extra)
                : bot.telegram.sendDocument(targetUserId, payload, extra));
            sent++;
            if (extra.caption) textSent = true;
            results.push({ index: i, filename, kind, ok: true });
        } catch (err) {
            const message = describeAdminFileError(err);
            noteError(err);
            failed++;
            results.push({ index: i, filename, kind, ok: false, error: message });
            if (isTerminalRecipientError(err)) stopped = true;
            console.warn(`[AdminSendFile] Falló archivo ${i + 1} para ${targetUserId}:`, err?.message || err);
        }

        if (i < files.length - 1 && !stopped) await sleep(SEND_DELAY_MS);
    }

    // El texto viaja como caption del primer archivo si cabe. Si no cabe, o si
    // el primer archivo falló, se envía una sola vez al final del bucle.
    if (captionText && !textSent && !terminalError) {
        try {
            await sendAdminFileWithRetry(() => bot.telegram.sendMessage(targetUserId, captionText, {
                parse_mode: 'HTML', protect_content: true
            }));
            textSent = true;
        } catch (err) {
            textFailed = true;
            noteError(err);
            console.warn('[AdminSendFile] Falló mensaje de texto para', targetUserId, ':', err?.message || err);
        }
    }

    if (!isAdmin(requesterId)) {
        try {
            const { data: senderData } = await supabase.from('users').select('first_name, username').eq('telegram_id', requesterId).single();
            const { data: targetData } = await supabase.from('users').select('first_name, username').eq('telegram_id', targetUserId).maybeSingle();
            const responderName = senderData?.username ? `@${escapeHTML(senderData.username)}` : `${escapeHTML(senderData?.first_name || 'Sub-Admin')} (${requesterId})`;
            const targetName = targetData?.first_name || `ID ${targetUserId}`;
            const targetUsername = targetData?.username ? ` @${escapeHTML(targetData.username)}` : '';
            const summary = results.map(r =>
                `${r.ok ? '✅' : r.error === 'Envío detenido: destinatario no disponible' ? '⏭️' : '❌'} ${r.index + 1}. ${escapeHTML(r.filename)}${r.ok ? '' : ` — ${escapeHTML(r.error || 'falló')}`}`
            ).join('\n');
            const noteText = rawMessage
                ? escapeHTML(rawMessage.length > 300 ? rawMessage.slice(0, 300) + '…' : rawMessage)
                : '';
            let notice = `✉️ <b>Mensaje de Sub-Admin ${responderName}</b>\n\n👤 <b>Para:</b> ${escapeHTML(targetName)}${targetUsername} (${targetUserId})\n\n${summary}`;
            if (noteText) notice += `\n\n━━━━━━━━━━━━━━━\n📨 ${noteText}`;
            if (notice.length > 4096) notice = notice.slice(0, 4093) + '...';
            for (const adminId of ADMIN_IDS) {
                try {
                    await bot.telegram.sendMessage(adminId, notice, { parse_mode: 'HTML' });
                } catch (e) {
                    console.warn(`[AdminSendFile] Error notificando a superadmin ${adminId}:`, e.message);
                }
            }

            // Reenviar cada archivo a los superadmins (debajo del resumen)
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const filename = sanitizeAttachmentFilename(file.originalname, i);
                const size = file.buffer?.length || 0;
                const asPhoto = /^image\//i.test(file.mimetype || '') && size <= PHOTO_LIMIT;
                const kind = asPhoto ? 'photo' : 'document';
                const extra = { parse_mode: 'HTML', protect_content: true };
                const payload = { source: file.buffer, filename };
                for (const adminId of ADMIN_IDS) {
                    try {
                        await sendAdminFileWithRetry(() => asPhoto
                            ? bot.telegram.sendPhoto(adminId, payload, extra)
                            : bot.telegram.sendDocument(adminId, payload, extra));
                    } catch (e) {
                        console.warn(`[AdminSendFile] Error reenviando archivo ${i + 1} a superadmin ${adminId}:`, e.message);
                    }
                }
            }
        } catch (e) {
            console.warn('[AdminSendFile] Error preparando notificación a superadmins:', e.message);
        }
    }

    const anyFailure = failed > 0 || skipped > 0 || textFailed;
    const success = sent > 0 && !anyFailure;
    const partial = sent > 0 && anyFailure;

    let status = 200;
    let error = null;
    if (terminalError) {
        status = 403;
        error = 'El usuario bloqueó el bot o el chat no está disponible';
    } else if (rateLimitError) {
        status = 429;
        error = 'Telegram limitó el envío (429). Inténtalo de nuevo en unos segundos';
    } else if (invalidFileError) {
        status = 400;
        error = 'El archivo no es válido para Telegram';
    } else if (sent === 0) {
        status = 502;
        error = 'No se pudo completar el envío';
    } else if (anyFailure) {
        error = firstError || 'Algunos archivos no se pudieron enviar';
    }

    const body = { success, partial, sent, failed, skipped, total: files.length, textSent, results };
    if (error) body.error = error;
    res.status(status).json(body);
});

// Obtener usuarios eliminados
app.get('/api/admin/deleted-users', async (req, res) => {
    const userId = req.verifiedTelegramId || req.query.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { data } = await supabase
        .from('deleted_users')
        .select('*')
        .order('deleted_at', { ascending: false });
    res.json(data || []);
});

// Obtener historial de un usuario eliminado
app.get('/api/admin/deleted-users/:telegramId/history', async (req, res) => {
    const userId = req.verifiedTelegramId || req.query.userId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'user_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const telegramId = parseInt(req.params.telegramId);
    if (isNaN(telegramId)) {
        return res.status(400).json({ error: 'ID inválido' });
    }
    const { data } = await supabase
        .from('deleted_users')
        .select('deposits_history, withdrawals_history')
        .eq('telegram_id', telegramId)
        .single();
    if (!data) {
        return res.status(404).json({ error: 'Usuario eliminado no encontrado' });
    }

    const deposits = (typeof data.deposits_history === 'string' ? JSON.parse(data.deposits_history) : (data.deposits_history || []));
    const withdrawals = (typeof data.withdrawals_history === 'string' ? JSON.parse(data.withdrawals_history) : (data.withdrawals_history || []));

    const rates = await getExchangeRates();
    const rateMap = { cup: 1, usd: rates.rate, usdt: rates.rate_usdt, trx: rates.rate_trx, mlc: rates.rate_mlc };
    const addAmountCup = item => ({
        ...item,
        amount_cup: Math.round(((item.currency === 'CUP' ? (parseFloat(item.amount) || 0) : (parseFloat(item.amount) || 0) * (rateMap[item.currency?.toLowerCase()] || 0))) * 100) / 100
    });

    const processorIds = [...new Set([...deposits, ...withdrawals].map(i => i.processed_by).filter(Boolean))];
    const processors = {};
    if (processorIds.length > 0) {
        const { data: usersData } = await supabase
            .from('users')
            .select('telegram_id, username')
            .in('telegram_id', processorIds);
        if (usersData) for (const u of usersData) processors[u.telegram_id] = u.username || null;
        const missingIds = processorIds.filter(id => !(id in processors));
        if (missingIds.length > 0) {
            const { data: deletedData } = await supabase
                .from('deleted_users')
                .select('telegram_id, username')
                .in('telegram_id', missingIds);
            if (deletedData) for (const u of deletedData) processors[u.telegram_id] = u.username || null;
        }
    }

    res.json({
        deposits: deposits.map(addAmountCup),
        withdrawals: withdrawals.map(addAmountCup),
        processors
    });
});

// ========== ENDPOINTS DE GESTIÓN DE ROLES (solo super admin) ==========

// Obtener todos los roles asignados
app.get('/api/admin/admin-roles', requireAdmin, async (req, res) => {
    try {
        const { data } = await supabase.from('admin_roles').select('*').order('telegram_id');
        const enriched = [];
        for (const row of data || []) {
            const { data: user } = await supabase
                .from('users')
                .select('first_name, username')
                .eq('telegram_id', row.telegram_id)
                .maybeSingle();
            enriched.push({
                telegram_id: row.telegram_id,
                role: row.role,
                created_at: row.created_at,
                assigned_by: row.assigned_by,
                user_name: user?.first_name || 'Desconocido',
                username: user?.username
            });
        }
        res.json(enriched);
    } catch (e) {
        console.error('Error obteniendo roles:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Obtener roles de un usuario específico
app.get('/api/admin/admin-roles/:telegramId', requireAdmin, async (req, res) => {
    try {
        const telegramId = parseInt(req.params.telegramId);
        const { data } = await supabase
            .from('admin_roles')
            .select('role')
            .eq('telegram_id', telegramId);
        const roles = (data || []).map(r => r.role);
        res.json({ telegram_id: telegramId, roles });
    } catch (e) {
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Asignar roles a un usuario (reemplaza todos los roles existentes)
app.put('/api/admin/admin-roles/:telegramId', requireAdmin, async (req, res) => {
    try {
        const telegramId = parseInt(req.params.telegramId);
        const { roles } = req.body; // array de strings: ['withdraw_approver', 'deposit_approver', 'schedule_manager']
        const uid = parseInt(req.verifiedTelegramId || req.body.userId);

        if (!Array.isArray(roles)) {
            return res.status(400).json({ error: 'roles debe ser un array' });
        }

        const validRoles = ['deposit_approver', 'withdraw_approver', 'schedule_manager', 'user_manager', 'user_deleter', 'activity_self', 'session_exporter'];
        for (const role of roles) {
            if (!validRoles.includes(role)) {
                return res.status(400).json({ error: `Rol inválido: ${role}` });
            }
        }

        // Eliminar todos los roles existentes del usuario
        await supabase.from('admin_roles').delete().eq('telegram_id', telegramId);

        // Insertar los nuevos roles
        if (roles.length > 0) {
            const inserts = roles.map(role => ({
                telegram_id: telegramId,
                role,
                assigned_by: uid
            }));
            const { error } = await supabase.from('admin_roles').insert(inserts);
            if (error) return res.status(500).json({ error: error.message });
        }

        // Refrescar caché de backend y del bot
        await refreshRolesCache();
        if (bot && typeof bot.refreshBotRolesCache === 'function') bot.refreshBotRolesCache().catch(e => console.error('Error refrescando cache del bot:', e));

        res.json({ success: true, telegram_id: telegramId, roles });
    } catch (e) {
        console.error('Error asignando roles:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Obtener mis propios roles (público autenticado)
app.get('/api/my-roles', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.json({ roles: [] });
    const roles = await getUserRoles(userId);
    res.json({ roles, isSuperAdmin: isAdmin(userId) });
});

// ========== ESTADÍSTICAS DE SUBADMINS (solo super admin) ==========

// Resumen agregado de todos los subadmins
app.get('/api/admin/subadmin-stats', requireAdmin, async (req, res) => {
    try {
        const { data: roleData } = await supabase.from('admin_roles').select('telegram_id');
        const subadminIds = [...new Set((roleData || []).map(r => Number(r.telegram_id)))];

        if (subadminIds.length === 0) return res.json([]);

        const { data: users } = await supabase
            .from('users')
            .select('telegram_id, first_name, username')
            .in('telegram_id', subadminIds);
        const userMap = {};
        for (const u of users || []) userMap[Number(u.telegram_id)] = u;

        let { start_date, end_date } = req.query;
        let startISO, endISO;

        if (start_date && end_date) {
            startISO = moment.tz(start_date, 'YYYY-MM-DD', TIMEZONE).startOf('day').toDate().toISOString();
            endISO = moment.tz(end_date, 'YYYY-MM-DD', TIMEZONE).endOf('day').toDate().toISOString();
        } else if (start_date) {
            startISO = moment.tz(start_date, 'YYYY-MM-DD', TIMEZONE).startOf('day').toDate().toISOString();
            endISO = moment.tz(start_date, 'YYYY-MM-DD', TIMEZONE).endOf('day').toDate().toISOString();
        } else if (end_date) {
            startISO = moment.tz(end_date, 'YYYY-MM-DD', TIMEZONE).startOf('day').toDate().toISOString();
            endISO = moment.tz(end_date, 'YYYY-MM-DD', TIMEZONE).endOf('day').toDate().toISOString();
        } else {
            startISO = moment.tz(TIMEZONE).startOf('day').toDate().toISOString();
            endISO = moment.tz(TIMEZONE).endOf('day').toDate().toISOString();
        }

        const depFilter = supabase.from('deposit_requests')
            .select('processed_by, amount, currency')
            .eq('status', 'approved')
            .in('processed_by', subadminIds)
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        const wdFilter = supabase.from('withdraw_requests')
            .select('processed_by, amount, currency')
            .eq('status', 'approved')
            .in('processed_by', subadminIds)
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        const [allDepositsRes, allWithdrawalsRes] = await Promise.all([depFilter, wdFilter]);
        const allDeposits = allDepositsRes.data || [];
        const allWithdrawals = allWithdrawalsRes.data || [];

        const rates = await getExchangeRates();
        const result = [];

        for (const id of subadminIds) {
            const userDeposits = (allDeposits || []).filter(d => Number(d.processed_by) === id);
            const userWithdrawals = (allWithdrawals || []).filter(w => Number(w.processed_by) === id);

            let depCount = 0, depCUP = 0, depUSD = 0;
            for (const d of userDeposits) {
                depCount++;
                const amt = parseFloat(d.amount) || 0;
                if (d.currency === 'USD') depUSD += amt;
                else if (d.currency === 'CUP') depCUP += amt;
                else depCUP += amt * (rates[d.currency.toLowerCase() === 'usdt' ? 'rate_usdt' : d.currency.toLowerCase() === 'trx' ? 'rate_trx' : 'rate_mlc'] || 0);
            }

            let wdCount = 0, wdCUP = 0, wdUSD = 0;
            for (const w of userWithdrawals) {
                wdCount++;
                const amt = parseFloat(w.amount) || 0;
                if (w.currency === 'USD') wdUSD += amt;
                else if (w.currency === 'CUP') wdCUP += amt;
                else wdCUP += amt * (rates[w.currency.toLowerCase() === 'usdt' ? 'rate_usdt' : w.currency.toLowerCase() === 'trx' ? 'rate_trx' : 'rate_mlc'] || 0);
            }

            const user = userMap[id] || {};
            result.push({
                telegram_id: id,
                first_name: user.first_name || 'Desconocido',
                username: user.username,
                deposit_count: depCount,
                deposit_total_cup: Math.round(depCUP * 100) / 100,
                deposit_total_usd: Math.round(depUSD * 100) / 100,
                withdraw_count: wdCount,
                withdraw_total_cup: Math.round(wdCUP * 100) / 100,
                withdraw_total_usd: Math.round(wdUSD * 100) / 100
            });
        }

        result.sort((a, b) => a.first_name.localeCompare(b.first_name));
        res.json(result);
    } catch (e) {
        console.error('Error obteniendo stats de subadmins:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// Detalle individual de un subadmin
app.get('/api/admin/subadmin-stats/:telegramId', async (req, res) => {
    try {
        const userId = req.verifiedTelegramId;
        if (!userId) return res.status(403).json({ error: 'No autorizado' });
        const targetId = parseInt(req.params.telegramId);
        if (isNaN(targetId)) return res.status(400).json({ error: 'ID inválido' });
        if (!isAdmin(userId) && !(await hasRole(userId, 'activity_self') && userId === targetId)) {
            return res.status(403).json({ error: 'No tienes permisos' });
        }
        const telegramId = targetId;

        let { start_date, end_date, start_time, end_time } = req.query;

        let startBound, endBound;
        if (!start_date && !end_date && !start_time && !end_time) {
            startBound = moment.tz(TIMEZONE).startOf('day');
            endBound = moment.tz(TIMEZONE).endOf('day');
        } else {
            const effStart = start_date || end_date || moment.tz(TIMEZONE).format('YYYY-MM-DD');
            const effEnd = end_date || start_date || moment.tz(TIMEZONE).format('YYYY-MM-DD');
            if (start_time && /^\d{2}:\d{2}$/.test(start_time)) {
                const [sh, sm] = start_time.split(':').map(Number);
                startBound = moment.tz(effStart, 'YYYY-MM-DD', TIMEZONE).startOf('day').add(sh, 'hours').add(sm, 'minutes');
            } else {
                startBound = moment.tz(effStart, 'YYYY-MM-DD', TIMEZONE).startOf('day');
            }
            if (end_time && /^\d{2}:\d{2}$/.test(end_time)) {
                const [eh, em] = end_time.split(':').map(Number);
                endBound = moment.tz(effEnd, 'YYYY-MM-DD', TIMEZONE).startOf('day').add(eh, 'hours').add(em, 'minutes');
            } else {
                endBound = moment.tz(effEnd, 'YYYY-MM-DD', TIMEZONE).endOf('day');
            }
        }

        const startISO = startBound.toDate().toISOString();
        const endISO = endBound.toDate().toISOString();

        let depQuery = supabase.from('deposit_requests')
            .select(`id, user_id, amount, currency, created_at, processed_at,
                users (first_name, username)`)
            .eq('processed_by', telegramId)
            .eq('status', 'approved')
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        let wdQuery = supabase.from('withdraw_requests')
            .select(`id, user_id, amount, currency, created_at, processed_at,
                users (first_name, username)`)
            .eq('processed_by', telegramId)
            .eq('status', 'approved')
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        depQuery = depQuery.order('processed_at', { ascending: false }).limit(100);
        wdQuery = wdQuery.order('processed_at', { ascending: false }).limit(100);

        // Rejected queries
        let depRejQuery = supabase.from('deposit_requests')
            .select(`id, user_id, amount, currency, created_at, processed_at,
                users (first_name, username)`)
            .eq('processed_by', telegramId)
            .eq('status', 'rejected')
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        let wdRejQuery = supabase.from('withdraw_requests')
            .select(`id, user_id, amount, currency, created_at, processed_at,
                users (first_name, username)`)
            .eq('processed_by', telegramId)
            .eq('status', 'rejected')
            .gte('processed_at', startISO)
            .lte('processed_at', endISO);

        depRejQuery = depRejQuery.order('processed_at', { ascending: false }).limit(100);
        wdRejQuery = wdRejQuery.order('processed_at', { ascending: false }).limit(100);

        const subadminRoles = await getUserRoles(telegramId);

        const [depositsRes, withdrawalsRes, depRejRes, wdRejRes, userRes] = await Promise.all([
            depQuery,
            wdQuery,
            depRejQuery,
            wdRejQuery,
            supabase.from('users')
                .select('first_name, username')
                .eq('telegram_id', telegramId)
                .maybeSingle()
        ]);

        const rates = await getExchangeRates();
        const rateMap = { cup: 1, usd: rates.rate, usdt: rates.rate_usdt, trx: rates.rate_trx, mlc: rates.rate_mlc };

        let formattedDeposits = (depositsRes.data || []).map(d => ({
            id: d.id,
            user_id: d.user_id,
            user_name: d.users?.first_name || 'Desconocido',
            username: d.users?.username,
            amount: parseFloat(d.amount) || 0,
            amount_cup: Math.round(((d.currency === 'CUP' ? (parseFloat(d.amount) || 0) : (parseFloat(d.amount) || 0) * (rateMap[d.currency?.toLowerCase()] || 0))) * 100) / 100,
            currency: d.currency,
            processed_at: d.processed_at
        }));

        let formattedWithdrawals = (withdrawalsRes.data || []).map(w => ({
            id: w.id,
            user_id: w.user_id,
            user_name: w.users?.first_name || 'Desconocido',
            username: w.users?.username,
            amount: parseFloat(w.amount) || 0,
            amount_cup: Math.round(((w.currency === 'CUP' ? (parseFloat(w.amount) || 0) : (parseFloat(w.amount) || 0) * (rateMap[w.currency?.toLowerCase()] || 0))) * 100) / 100,
            currency: w.currency,
            processed_at: w.processed_at
        }));

        let rejectedDeposits = (depRejRes.data || []).map(d => ({
            id: d.id,
            user_id: d.user_id,
            user_name: d.users?.first_name || 'Desconocido',
            username: d.users?.username,
            amount: parseFloat(d.amount) || 0,
            amount_cup: Math.round(((d.currency === 'CUP' ? (parseFloat(d.amount) || 0) : (parseFloat(d.amount) || 0) * (rateMap[d.currency?.toLowerCase()] || 0))) * 100) / 100,
            currency: d.currency,
            processed_at: d.processed_at,
            type: 'depósito'
        }));

        let rejectedWithdrawals = (wdRejRes.data || []).map(w => ({
            id: w.id,
            user_id: w.user_id,
            user_name: w.users?.first_name || 'Desconocido',
            username: w.users?.username,
            amount: parseFloat(w.amount) || 0,
            amount_cup: Math.round(((w.currency === 'CUP' ? (parseFloat(w.amount) || 0) : (parseFloat(w.amount) || 0) * (rateMap[w.currency?.toLowerCase()] || 0))) * 100) / 100,
            currency: w.currency,
            processed_at: w.processed_at,
            type: 'retiro'
        }));

        // Combine rejected items sorted by processed_at
        const allRejected = [...rejectedDeposits, ...rejectedWithdrawals].sort((a, b) => {
            const da = a.processed_at ? new Date(a.processed_at) : new Date(0);
            const db = b.processed_at ? new Date(b.processed_at) : new Date(0);
            return db - da;
        });

        // Totals
        const totalDepositAmount = formattedDeposits.reduce((sum, d) => sum + d.amount, 0);
        const totalDepositCUP = formattedDeposits.reduce((sum, d) => sum + d.amount_cup, 0);
        const totalWithdrawAmount = formattedWithdrawals.reduce((sum, w) => sum + w.amount, 0);
        const totalWithdrawCUP = formattedWithdrawals.reduce((sum, w) => sum + w.amount_cup, 0);

        // Separate CUP and USD totals (incluye crypto/MLC convertidos a CUP en deposit_cup)
        const depositCupTotal = formattedDeposits.reduce((sum, d) => {
            if (d.currency === 'CUP') return sum + d.amount;
            if (d.currency === 'USD') return sum;
            return sum + d.amount_cup;
        }, 0);
        const depositUsdTotal = formattedDeposits.filter(d => d.currency === 'USD').reduce((sum, d) => sum + d.amount, 0);
        const withdrawCupTotal = formattedWithdrawals.reduce((sum, w) => {
            if (w.currency === 'CUP') return sum + w.amount;
            if (w.currency === 'USD') return sum;
            return sum + w.amount_cup;
        }, 0);
        const withdrawUsdTotal = formattedWithdrawals.filter(w => w.currency === 'USD').reduce((sum, w) => sum + w.amount, 0);

        res.json({
            telegram_id: telegramId,
            first_name: userRes.data?.first_name || 'Desconocido',
            username: userRes.data?.username,
            roles: subadminRoles,
            deposits: formattedDeposits,
            withdrawals: formattedWithdrawals,
            rejected: allRejected,
            totals: {
                deposit_count: formattedDeposits.length,
                deposit_amount_total: Math.round(totalDepositAmount * 100) / 100,
                deposit_cup_total: Math.round(totalDepositCUP * 100) / 100,
                deposit_cup: Math.round(depositCupTotal * 100) / 100,
                deposit_usd: Math.round(depositUsdTotal * 100) / 100,
                withdraw_count: formattedWithdrawals.length,
                withdraw_amount_total: Math.round(totalWithdrawAmount * 100) / 100,
                withdraw_cup_total: Math.round(totalWithdrawCUP * 100) / 100,
                withdraw_cup: Math.round(withdrawCupTotal * 100) / 100,
                withdraw_usd: Math.round(withdrawUsdTotal * 100) / 100
            }
        });
    } catch (e) {
        console.error('Error obteniendo detalle de subadmin:', e);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// ========== ENDPOINTS ACCESIBLES POR ROLE-BASED USERS ==========

// Obtener solicitudes de depósito pendientes (deposit_approver o admin)
app.get('/api/admin/pending-deposits-role', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'deposit_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { data, error } = await supabase
        .from('deposit_requests')
        .select(`
            id, user_id, amount, currency, screenshot_url, status, created_at,
            users (first_name, username),
            deposit_methods (name, card, confirm)
        `)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    const formatted = (data || []).map(d => ({
        id: d.id, user_id: d.user_id, user_name: d.users?.first_name || 'Desconocido',
        username: d.users?.username, amount: d.amount, currency: d.currency,
        screenshot_url: d.screenshot_url, method_name: d.deposit_methods?.name,
        method_card: d.deposit_methods?.card, method_confirm: d.deposit_methods?.confirm,
        created_at: d.created_at
    }));
    res.json(formatted);
});

// Aprobar depósito (deposit_approver o admin)
app.post('/api/admin/pending-deposits-role/:id/approve', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'deposit_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { id } = req.params;
    const { data: request, error: fetchError } = await supabase
        .from('deposit_requests').update({ status: 'approved', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id).eq('status', 'pending').select().single();
    if (fetchError || !request) return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });

    const currencyNorm = String(request.currency || '').toUpperCase();

    const { data: user } = await supabase
        .from('users')
        .select('cup, usd, bonus_cup')
        .eq('telegram_id', request.user_id)
        .single();

    let newCup = parseFloat(user?.cup) || 0;
    let newUsd = parseFloat(user?.usd) || 0;
    let bonusCup = parseFloat(user?.bonus_cup) || 0;
    let bonusMovedCup = 0;

    if (currencyNorm === 'CUP') newCup += parseFloat(request.amount);
    else if (currencyNorm === 'USD') newUsd += parseFloat(request.amount);
    else { const cupAmount = await convertToCUP(parseFloat(request.amount), currencyNorm); newCup += cupAmount; }

    if (bonusCup > 0) {
        const { data: prevApproved } = await supabase.from('deposit_requests').select('id').eq('user_id', request.user_id).eq('status', 'approved').neq('id', parseInt(id)).limit(1);
        if (!(prevApproved && prevApproved.length > 0)) {
            newCup += bonusCup;
            bonusMovedCup = bonusCup;
            bonusCup = 0;
        }
    }

    await supabase.from('users').update({ cup: newCup, usd: newUsd, bonus_cup: bonusCup, bonus_updated_by_admin: null, updated_at: new Date() }).eq('telegram_id', request.user_id);

    res.json({ success: true });
    (async () => {
        try {
            const creditedAmount = currencyNorm === 'USD' ? parseFloat(request.amount) : await convertToCUP(parseFloat(request.amount), currencyNorm);
            const depositedAmountText = request.amount && /[a-zA-Z]/.test(String(request.amount))
                ? String(request.amount)
                : `${request.amount} ${currencyNorm}`;
            const creditCurrency = currencyNorm === 'USD' ? 'USD' : 'CUP';
            const currencySymbol = creditCurrency === 'USD' ? '💵' : '🇨🇺';
            // Cualquier depósito que no sea en USD (CUP, USDT, TRX, MLC): el monto
            // se acredita en CUP, pero el texto dice "saldo principal" en vez de
            // "saldo CUP".
            const destinationLabel = (currencyNorm !== 'USD') ? 'principal' : creditCurrency;

            let text =
                `✅ <b>Depósito aprobado</b>\n\n` +
                `💰 Monto depositado: ${depositedAmountText}\n` +
                `${currencySymbol} ${Math.round(creditedAmount * 100) / 100 === 1.00 ? 'Se acreditó' : 'Se acreditaron'} ${creditedAmount.toFixed(2)} ${creditCurrency} a tu saldo ${destinationLabel}.\n`;

            if (currencyNorm === 'USD') {
                text += `ℹ️ Con tu saldo USD también puedes transferir en CUP; además retirar en CUP, USDT, TRX o MLC según los métodos disponibles.\n`;
            }
            if (bonusMovedCup > 0) {
                text += `🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
            }
            text += `\n\n¡Gracias por confiar en nosotros!`;
            if (bot && bot.telegram) await bot.telegram.sendMessage(request.user_id, text, { parse_mode: 'HTML' });
            updatePendingNotifications(`deposit_${id}`, `✅ <b>Depósito #${id} aprobado</b> por un administrador.`, userId);
        } catch (e) {}
    })();
});

// Rechazar depósito (deposit_approver o admin)
app.post('/api/admin/pending-deposits-role/:id/reject', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'deposit_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { id } = req.params;
    const { data: request, error: fetchError } = await supabase
        .from('deposit_requests').update({ status: 'rejected', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id).eq('status', 'pending').select().single();
    if (fetchError || !request) return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    res.json({ success: true });
    (async () => {
        try {
            if (bot && bot.telegram) await bot.telegram.sendMessage(request.user_id, `❌ <b>Depósito rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`, { parse_mode: 'HTML' });
        } catch (e) {}
        updatePendingNotifications(`deposit_${id}`, `❌ <b>Depósito #${id} rechazado</b> por un administrador.`, userId);
    })();
});

// Obtener solicitudes de retiro pendientes (withdraw_approver o admin)
app.get('/api/admin/pending-withdraws-role', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'withdraw_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { data, error } = await supabase
        .from('withdraw_requests')
        .select(`
            id, user_id, amount, currency, account_info, status, created_at,
            users (first_name, username),
            withdraw_methods (name, card, confirm)
        `)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    const formatted = (data || []).map(w => ({
        id: w.id, user_id: w.user_id, user_name: w.users?.first_name || 'Desconocido',
        username: w.users?.username, amount: w.amount, currency: w.currency,
        account_info: w.account_info, method_name: w.withdraw_methods?.name,
        method_card: w.withdraw_methods?.card, method_confirm: w.withdraw_methods?.confirm,
        created_at: w.created_at
    }));
    res.json(formatted);
});

// Aprobar retiro (withdraw_approver o admin)
app.post('/api/admin/pending-withdraws-role/:id/approve', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'withdraw_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { id } = req.params;
    const { data: request, error: fetchError } = await supabase
        .from('withdraw_requests').select('*')
        .eq('id', id).eq('status', 'pending').single();
    if (fetchError || !request) return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });

    const user = await getOrCreateUser(request.user_id);
    // Igual que en la aprobación de admin: tasa vigente (como al crear), sin el
    // "originalRate" = amount/amount_usd que rompía la valoración del saldo USD
    // en retiros MLC/TRX/USDT (falso "saldo insuficiente").
    const debitPlan = await buildRealBalanceDebitPlan(user, parseFloat(request.amount), request.currency);
    if (!debitPlan.ok) return res.status(400).json({ error: debitPlan.errorMessage || '❌ Saldo insuficiente' });

    let newCup = (parseFloat(user.cup) || 0) - debitPlan.cupDebit;
    let newUsd = (parseFloat(user.usd) || 0) - debitPlan.usdDebit;

    await supabase
        .from('withdraw_requests').update({ status: 'approved', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id);

    await supabase.from('users').update({ cup: newCup, usd: newUsd, updated_at: new Date() }).eq('telegram_id', request.user_id);

    try {
        if (bot && bot.telegram) await bot.telegram.sendMessage(request.user_id,
            `✅ <b>Retiro aprobado</b>\n\n💰 Monto retirado: ${request.amount} ${String(request.currency || '').toUpperCase()}\n💵 ${(debitPlan.cupDebit === 0 && debitPlan.usdDebit === 1) ? 'Se debitó' : 'Se debitaron'} ${debitPlan.cupDebit.toFixed(2)} CUP y ${debitPlan.usdDebit.toFixed(2)} USD de tu saldo real.\n\n📌 En breve los fondos serán enviados a tu cuenta.`,
            { parse_mode: 'HTML' });
    } catch (e) {}
    updatePendingNotifications(`withdraw_${id}`, `✅ <b>Retiro #${id} aprobado</b> por un administrador.`, userId);
    res.json({ success: true });
});

// Rechazar retiro (withdraw_approver o admin)
app.post('/api/admin/pending-withdraws-role/:id/reject', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'withdraw_approver'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { id } = req.params;
    const { data: request, error: fetchError } = await supabase
        .from('withdraw_requests').update({ status: 'rejected', processed_at: new Date(), processed_by: parseInt(userId) })
        .eq('id', id).eq('status', 'pending').select().single();
    if (fetchError || !request) return res.status(404).json({ error: 'Solicitud no encontrada o ya procesada' });
    try {
        if (bot && bot.telegram) await bot.telegram.sendMessage(request.user_id,
            `❌ <b>Retiro rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`,
            { parse_mode: 'HTML' });
    } catch (e) {}
    updatePendingNotifications(`withdraw_${id}`, `❌ <b>Retiro #${id} rechazado</b> por un administrador.`, userId);
    res.json({ success: true });
});

// Obtener configuración de horarios (schedule_manager o admin)
app.get('/api/admin/schedule-config', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'schedule_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const start = await getWithdrawTimeStart();
    const end = await getWithdrawTimeEnd();
    const { data: overrideData } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'withdraw_manual_override')
        .single();
    const manualOverride = overrideData?.value || 'none';
    const available = await isWithdrawTime();
    res.json({ start, end, manualOverride, available });
});

// Actualizar horario de retiros (schedule_manager o admin)
app.put('/api/admin/schedule-config', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'schedule_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }
    const { start, end } = req.body;

    try {
        const wasOpen = await isWithdrawTime();

        if (start !== undefined) {
            await supabase.from('app_config').upsert({ key: 'withdraw_time_start', value: start.toString() }, { onConflict: 'key' });
        }
        if (end !== undefined) {
            await supabase.from('app_config').upsert({ key: 'withdraw_time_end', value: end.toString() }, { onConflict: 'key' });
        }

        if (start !== undefined || end !== undefined) {
            const { data: overrideData } = await supabase
                .from('app_config')
                .select('value')
                .eq('key', 'withdraw_manual_override')
                .single();
            const currentOverride = overrideData?.value || 'none';

            if (currentOverride === 'open') {
                const now = moment.tz(TIMEZONE);
                const currentHour = now.hour() + now.minute() / 60;
                const newStart = start !== undefined ? start : await getWithdrawTimeStart();
                const newEnd = end !== undefined ? end : await getWithdrawTimeEnd();

                if (currentHour >= newStart && currentHour < newEnd) {
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_manual_override', value: 'none' }, { onConflict: 'key' });
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_manual_override_expiry', value: null }, { onConflict: 'key' });
                }

                await supabase
                    .from('app_config')
                    .upsert({ key: 'withdraw_schedule_changed', value: 'true' }, { onConflict: 'key' });
            } else if (wasOpen) {
                await supabase
                    .from('app_config')
                    .upsert({ key: 'withdraw_manual_override', value: 'none' }, { onConflict: 'key' });
                await supabase
                    .from('app_config')
                    .upsert({ key: 'withdraw_manual_override_expiry', value: null }, { onConflict: 'key' });

                const now = moment.tz(TIMEZONE);
                const currentHour = now.hour() + now.minute() / 60;
                const newStart = start !== undefined ? start : await getWithdrawTimeStart();
                const newEnd = end !== undefined ? end : await getWithdrawTimeEnd();

                if (currentHour < newStart || currentHour >= newEnd) {
                    const startStr = formatHour12(newStart);
                    const endStr = formatHour12(newEnd);
                    const todayStart = now.clone().startOf('day').add(newStart, 'hours');
                    const nextOpeningIsToday = now.isBefore(todayStart);
                    const openingDayStr = nextOpeningIsToday ? 'hoy' : 'mañana';
                    await broadcastToAllUsers(
                        `⏰ <b>Horario de Retiros CERRADO</b>\n\n` +
                        `La ventana de retiros ha finalizado. Vuelve ${openingDayStr} en su nuevo horario de ${startStr} a ${endStr} (hora Cuba).`
                    );
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_schedule_changed', value: 'false' }, { onConflict: 'key' });
                } else {
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_schedule_changed', value: 'true' }, { onConflict: 'key' });
                }
            } else {
                const now = moment.tz(TIMEZONE);
                const currentHour = now.hour() + now.minute() / 60;
                const newStart = start !== undefined ? start : await getWithdrawTimeStart();
                const newEnd = end !== undefined ? end : await getWithdrawTimeEnd();

                if (currentHour >= newStart && currentHour < newEnd) {
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_manual_override', value: 'none' }, { onConflict: 'key' });
                    await supabase
                        .from('app_config')
                        .upsert({ key: 'withdraw_manual_override_expiry', value: null }, { onConflict: 'key' });
                }

                await supabase
                    .from('app_config')
                    .upsert({ key: 'withdraw_schedule_changed', value: 'true' }, { onConflict: 'key' });
            }
        }

        // Broadcast apertura programada si el cambio de horario nos dejó dentro de la ventana
        if (start !== undefined || end !== undefined) {
            const nowAfterChange = moment.tz(TIMEZONE);
            const currentHourAfter = nowAfterChange.hour() + nowAfterChange.minute() / 60;
            const finalStart = start !== undefined ? start : await getWithdrawTimeStart();
            const finalEnd = end !== undefined ? end : await getWithdrawTimeEnd();

            if (!wasOpen && currentHourAfter >= finalStart && currentHourAfter < finalEnd) {
                const startStr = formatHour12(finalStart);
                const endStr = formatHour12(finalEnd);
                await broadcastToAllUsers(
                    `⏰ <b>Horario de Retiros ABIERTO</b>\n\n` +
                    `Ya puedes solicitar tus retiros de ${startStr} a ${endStr} (hora Cuba).\n` +
                    `Puedes retirar en CUP, USD, USDT, TRX o MLC según los métodos disponibles.`
                );
            }
        }

        res.json({ success: true, message: 'Horario actualizado' });
    } catch (e) {
        res.status(500).json({ error: 'Error al actualizar horario' });
    }
});

// Toggle manual de retiros (schedule_manager o admin)
app.post('/api/admin/schedule-toggle', async (req, res) => {
    const userId = req.verifiedTelegramId;
    if (!userId) return res.status(403).json({ error: 'No autorizado' });
    if (!isAdmin(userId) && !(await hasRole(userId, 'schedule_manager'))) {
        return res.status(403).json({ error: 'No tienes permisos' });
    }

    const { action } = req.body;
    if (!action || !['open', 'close'].includes(action)) {
        return res.status(400).json({ error: 'Acción inválida. Use "open" o "close".' });
    }

    const start = await getWithdrawTimeStart();
    const end = await getWithdrawTimeEnd();
    const wasOpen = await isWithdrawTime();

    const now = moment.tz(TIMEZONE);
    const currentHour = now.hour() + now.minute() / 60;
    const insideWindow = currentHour >= start && currentHour < end;

    // Dentro del horario programado → el toggle manual no tiene efecto
    if (insideWindow) {
        return res.status(400).json({
            error: action === 'open'
                ? 'La sesión ya está abierta por el horario programado.'
                : 'La sesión ya está abierta por el horario programado. No se puede cerrar manualmente.'
        });
    }

    // Fuera del horario: solo cambiar si realmente cambia el estado
    if ((action === 'open' && wasOpen) || (action === 'close' && !wasOpen)) {
        let errorMsg;
        if (wasOpen) {
            errorMsg = 'La sesión ya está abierta fuera del horario programado.';
        } else {
            const { data: overrideData } = await supabase
                .from('app_config')
                .select('value')
                .eq('key', 'withdraw_manual_override')
                .single();
            const currentOverride = overrideData?.value || 'none';
            errorMsg = currentOverride === 'close'
                ? 'La sesión ya está cerrada fuera del horario programado.'
                : 'La sesión ya está cerrada por el horario programado.';
        }
        return res.status(400).json({ error: errorMsg });
    }

    // Set override (tendrá efecto real)
    await supabase
        .from('app_config')
        .upsert({ key: 'withdraw_manual_override', value: action }, { onConflict: 'key' });

    // Apply expiry logic
    let expiryDate = null;

    if (action === 'open') {
        await clearManualOverrideExpiry();
    } else {
        const todayStart = now.clone().startOf('day').add(start, 'hours');
        if (now.isBefore(todayStart)) {
            expiryDate = todayStart.toDate();
        } else {
            expiryDate = todayStart.add(1, 'day').toDate();
        }
    }

    if (expiryDate) {
        await setManualOverrideExpiry(expiryDate);
    } else {
        await clearManualOverrideExpiry();
    }

    // Notificar a todos los usuarios
    const startStr = formatHour12(start);
    const endStrFormatted = formatHour12(end);
    let message = '';
    if (action === 'open') {
        message =
            `⏰ <b>Horario de Retiros ABIERTO</b>\n\n` +
            `Ya puedes solicitar tus retiros desde este momento.\n` +
            `Puedes retirar en CUP, USD, USDT, TRX o MLC según los métodos disponibles.`;
    } else {
        const todayStart = now.clone().startOf('day').add(start, 'hours');
        const nextOpeningIsToday = now.isBefore(todayStart);
        const openingDayStr = nextOpeningIsToday ? 'hoy' : 'mañana';
        message =
            `⏰ <b>Horario de Retiros CERRADO</b>\n\n` +
            `La ventana de retiros ha finalizado. Se reabrirá ${openingDayStr} de ${startStr} a ${endStrFormatted} (hora Cuba).`;
    }

    await broadcastToAllUsers(message, 'HTML');

    res.json({ success: true, available: !wasOpen });
});

// ========== SERVIDOR ESTÁTICO ==========
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'webapp', 'index.html'));
});
app.get('/app.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'webapp', 'app.html'));
});

// ========== SELF-PING (mantener instancia despierta en Render) ==========
if (RENDER_URL) {
    setInterval(async () => {
        try {
            await axios.get(RENDER_URL, { timeout: 30000 });
        } catch (e) {
            console.error('[Self-ping] Error:', e.message);
        }
    }, 5 * 60 * 1000);
}

// ========== MANEJADORES GLOBALES DE ERRORES ==========
process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason?.message || reason);
    if (reason?.stack) console.error(reason.stack);
});
process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err?.message || err);
    if (err?.stack) console.error(err.stack);
});

// ========== INICIAR SERVIDOR Y BOT ==========
app.listen(PORT, () => {
    console.log(`🚀 Backend corriendo en http://localhost:${PORT}`);
    console.log(`📡 WebApp servida en ${WEBAPP_URL}`);
    console.log(`🤖 Iniciando bot de Telegram...`);
});

// Import and launch bot asynchronously to support ESM modules with top-level await
// Load bot via require (CommonJS) and launch it. Use promise handlers
// instead of top-level await/import to avoid ambiguous module format errors
try {
    const required = require('./bot.js');
    bot = required.default || required;

    // Compartir el tracker de notificaciones con bot.js
    bot.pendingNotifications = pendingNotifications;

    // Exponer killBotPendingsByCanon al bot para que bot.js pueda invalidar pendings del web
    // cuando el bot apuesta directo (consumiendo cupo) mientras el modal web está abierto.
    bot.killBotPendingsByCanon = killBotPendingsByCanon;

    // Actualizar botInfo inmediatamente (sin esperar al launch)
    if (bot && bot.telegram && typeof bot.telegram.getMe === 'function') {
        bot.telegram.getMe().then(info => {
            botInfo = info;
            console.log('Bot info actualizada:', botInfo);
        }).catch(e => console.error('Error actualizando botInfo:', e));
    }

    if (bot && typeof bot.launch === 'function') {
        let launchAttempts = 0;
        let launchInProgress = false;
        let botStarted = false;

        const launchBotWithRetry = () => {
            if (botStarted || launchInProgress) return;

            launchInProgress = true;
            launchAttempts += 1;

            bot.telegram.deleteWebhook()
                .catch(() => {})
                .finally(() => {
                    bot.launch()
                        .then(() => {
                            botStarted = true;
                            launchInProgress = false;
                            bot.telegram.getMe().then(info => {
                                botInfo = info;
                                console.log('Bot info actualizada:', botInfo);
                            }).catch(e => console.error('Error actualizando botInfo:', e));
                            console.log('🤖 Bot de Telegram iniciado correctamente (polling, webhook desactivado)');
                        })
                        .catch(err => {
                            launchInProgress = false;
                            const canRetry = BOT_LAUNCH_MAX_RETRIES === 0 || launchAttempts < BOT_LAUNCH_MAX_RETRIES;
                            const retryDelay = Math.min(BOT_LAUNCH_RETRY_BASE_MS * Math.pow(2, launchAttempts - 1), BOT_LAUNCH_RETRY_MAX_MS);
                            const errorCode = err?.code || err?.errno || 'UNKNOWN';

                            console.error(`❌ Error al iniciar el bot (intento ${launchAttempts}, código ${errorCode}):`, err?.message || err);

                            if (canRetry) {
                                console.log(`🔁 Reintentando iniciar bot en ${Math.round(retryDelay / 1000)}s...`);
                                setTimeout(launchBotWithRetry, retryDelay);
                            } else {
                                console.error('⛔ Se alcanzó el máximo de reintentos para iniciar el bot.');
                            }
                        });
                });
        };

        launchBotWithRetry();

        process.once('SIGINT', () => bot.stop('SIGINT'));
        process.once('SIGTERM', () => bot.stop('SIGTERM'));
    } else {
        console.warn('⚠️ Bot cargado pero no tiene método launch()');
    }
} catch (err) {
    console.error('❌ Error cargando bot.js con require():', err);
}

module.exports = app;
