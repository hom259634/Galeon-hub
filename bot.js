// ==============================
// bot.js - Bot de Telegram para 4pu3$t4$_Qva
// Versión completa con todas las funcionalidades:
// - Registro de usuarios con bono en CUP (solo una vez) - AHORA PRIMERO BIENVENIDA, LUEGO BONO
// - Apuestas en CUP/USD (fijo, corridos, centena, parle)
// - Depósitos y retiros multi-moneda (CUP, USD, USDT, TRX, MLC)
// - Transferencias entre usuarios (solo CUP/USD)
// - Panel de administración completo
// - Notificaciones de sesiones y números ganadores
// - Horarios de retiros (10:00 PM - 11:30 PM hora Cuba)
// - Emojis regionales en números ganadores
// - Corrección de NaN en bono
// - Retiros cripto con campos separados (wallet + red)
// - SISTEMA DE SOPORTE: los mensajes de usuarios se reenvían a admins con opción de responder
// ==============================

require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const { Telegraf, Markup } = require('telegraf');
const { message } = require('telegraf/filters');
const LocalSession = require('telegraf-session-local');
const { createClient } = require('@supabase/supabase-js');
const cron = require('node-cron');
const moment = require('moment-timezone');
const axios = require('axios');

// ========== MÓDULO COMPARTIDO DE CANONIZACIÓN ==========
const {
    normalizeParleValue,
    canonizeItems,
    canonizeItemsForCrossResolution,
    setsIntersect
} = require('./shared/canonization');

// ========== CONFIGURACIÓN DESDE .ENV ==========
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = process.env.ADMIN_IDS ? process.env.ADMIN_IDS.split(',').map(id => parseInt(id.trim())) : [];
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BONUS_CUP_DEFAULT = parseFloat(process.env.BONUS_CUP_DEFAULT) || 0;
const TIMEZONE = process.env.TIMEZONE || 'America/Havana';
const WEBAPP_URL = process.env.WEBAPP_URL || 'http://localhost:3000';
const OCR_API_KEY = process.env.OCR_API_KEY || '';
const broadcastMap = new Map();
const supportReplyMessageIds = new Map();
const supportNotifyMessageIds = new Map(); // userId -> Map<userMessageId, Map<adminId, notificationMessageId>>
const supportAnsweredMessageIds = new Map(); // userId -> Map<userMessageId, Map<adminId, notificationMessageId>> (mensajes ya respondidos, solo botón de silenciar)
const supportUserMessages = new Map(); // userId -> Map<userMessageId, { text, firstName }>

// ========== HORARIO DE RETIROS (hora Cuba) ==========
// Disponibles diariamente de 10:00 PM a 11:30 PM (hora Cuba)
const WITHDRAW_HOURS = { start: 22, end: 23.5};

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

function formatHourDecimal(hourDecimal) {
    const h = Math.floor(hourDecimal);
    const m = Math.round((hourDecimal - h) * 60);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
}

// ========== INICIALIZAR SUPABASE ==========
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ========== INICIALIZAR BOT ==========
const bot = new Telegraf(BOT_TOKEN);
bot.pendingNotifications = new Map();
let botInfo = { username: 'bot', first_name: 'Bot' };

// Obtiene el nombre del bot vía getMe() cada vez (sin cache)
async function getBotName() {
    try {
        const me = await bot.telegram.getMe();
        return me.first_name || '4pu3$t4$Qva®';
    } catch (e) {
        console.error('[Bot] Error obteniendo nombre del bot via getMe():', e.message);
        return '4pu3$t4$Qva®';
    }
}

// Helper para generar clave compuesta en pendingLimitModals
function getModalKey(lottery, betType, uid) {
    return `${lottery}:${betType}:${uid}`;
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

// ========== CONFIGURAR COMANDOS DEL MENÚ LATERAL ==========
const MENU_COMMANDS = [
  { command: 'start', description: '🏠 Inicio' },
  { command: 'jugar', description: '🎲 Jugar' },
  { command: 'mi_dinero', description: '💰 Mi dinero' },
  { command: 'mis_jugadas', description: '📋 Mis jugadas' },
  { command: 'referidos', description: '👥 Referidos' },
    { command: 'web_app', description: '🌐 Abrir Web-App' },
  { command: 'ayuda', description: '❓ Ayuda' },
    { command: 'cancel', description: '❌ Cancelar operación' }
];

async function setMenuCommandsWithRetry(attempt = 1) {
    try {
        await bot.telegram.setMyCommands(MENU_COMMANDS);
        console.log('✅ Comandos del bot configurados');
    } catch (err) {
        const isTimeout = err?.code === 'ETIMEDOUT' || err?.errno === 'ETIMEDOUT';
        const retryDelay = Math.min(5000 * Math.pow(2, attempt - 1), 60000);
        console.error(`Error al setear comandos (intento ${attempt}):`, err?.message || err);

        if (isTimeout || attempt < 5) {
            setTimeout(() => {
                setMenuCommandsWithRetry(attempt + 1);
            }, retryDelay);
        }
    }
}

setMenuCommandsWithRetry();

// ========== SESIÓN LOCAL ==========
const localSession = new LocalSession({ database: 'session_db.json' });
bot.use(localSession.middleware());
// Tracking cross-channel
if (!global.resolvedWebCanon) global.resolvedWebCanon = new Map();
if (!global.resolvedBotCanon) global.resolvedBotCanon = new Map();
// Exponer para que backend.js pueda limpiar la sesión del bot al resolver desde la web
bot.localSession = localSession;
if (!bot.pendingLimitModals) bot.pendingLimitModals = new Map();

// ========== FUNCIÓN PARA VERIFICAR SI UN USUARIO ES ADMIN ==========
function isAdmin(userId) {
    return ADMIN_IDS.includes(Number(userId));
}

// ========== SISTEMA DE ROLES ADMINISTRATIVOS ==========
let botRolesCache = { withdrawApprovers: [], depositApprovers: [], scheduleManagers: [], userManagers: [], userDeleters: [], activitySelf: [], sessionExporters: [], lastFetch: 0 };
const BOT_ROLES_CACHE_TTL = 60000;

async function refreshBotRolesCache() {
    try {
        const { data } = await supabase.from('admin_roles').select('telegram_id, role');
        botRolesCache.withdrawApprovers = data?.filter(r => r.role === 'withdraw_approver').map(r => Number(r.telegram_id)) || [];
        botRolesCache.depositApprovers = data?.filter(r => r.role === 'deposit_approver').map(r => Number(r.telegram_id)) || [];
        botRolesCache.scheduleManagers = data?.filter(r => r.role === 'schedule_manager').map(r => Number(r.telegram_id)) || [];
        botRolesCache.userManagers = data?.filter(r => r.role === 'user_manager').map(r => Number(r.telegram_id)) || [];
        botRolesCache.userDeleters = data?.filter(r => r.role === 'user_deleter').map(r => Number(r.telegram_id)) || [];
        botRolesCache.activitySelf = data?.filter(r => r.role === 'activity_self').map(r => Number(r.telegram_id)) || [];
        botRolesCache.sessionExporters = data?.filter(r => r.role === 'session_exporter').map(r => Number(r.telegram_id)) || [];
        botRolesCache.lastFetch = Date.now();
    } catch (e) {
        console.error('Error refreshing bot roles cache:', e);
    }
}

async function ensureBotRolesCache() {
    if (Date.now() - botRolesCache.lastFetch > BOT_ROLES_CACHE_TTL) await refreshBotRolesCache();
}

async function hasRole(userId, role) {
    await ensureBotRolesCache();
    const id = Number(userId);
    if (isAdmin(id)) return true;
    switch (role) {
        case 'withdraw_approver': return botRolesCache.withdrawApprovers.includes(id);
        case 'deposit_approver': return botRolesCache.depositApprovers.includes(id);
        case 'schedule_manager': return botRolesCache.scheduleManagers.includes(id);
        case 'user_manager': return botRolesCache.userManagers.includes(id);
        case 'user_deleter': return botRolesCache.userDeleters.includes(id);
        case 'activity_self': return botRolesCache.activitySelf.includes(id);
        case 'session_exporter': return botRolesCache.sessionExporters.includes(id);
        default: return false;
    }
}

function hasAnyRole(userId) {
    if (isAdmin(userId)) return true;
    const id = Number(userId);
    return botRolesCache.withdrawApprovers.includes(id) ||
           botRolesCache.depositApprovers.includes(id) ||
           botRolesCache.scheduleManagers.includes(id) ||
           botRolesCache.userManagers.includes(id) ||
           botRolesCache.userDeleters.includes(id) ||
           botRolesCache.activitySelf.includes(id) ||
           botRolesCache.sessionExporters.includes(id);
}

refreshBotRolesCache();
// Refrescar cache de roles cada 15s para reflejar cambios de privilegios rápidamente
setInterval(() => refreshBotRolesCache().catch(e => console.error('Error refrescando cache de roles del bot:', e)), 15000);

async function userHasApprovedDeposit(telegramId) {
    try {
        const { count, error } = await supabase
            .from('deposit_requests')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', parseInt(telegramId))
            .eq('status', 'approved');

        if (error) {
            console.error('Error verificando depósitos aprobados (bot):', error);
            return false;
        }

        return (count || 0) > 0;
    } catch (e) {
        console.error('Excepción verificando depósitos aprobados (bot):', e);
        return false;
    }
}

// ========== FUNCIONES AUXILIARES =====dame el comando para la migracion en sql console=====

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

// ========== EXPORTACIÓN DE JUGADAS DE SESIÓN (ENLACE POR TOKEN ALEATORIO) ==========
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

// Garantiza que botInfo.first_name esté resuelto (vía getMe) antes de generar
// un enlace de apuestas. Si ya se resolvió, no vuelve a llamar a la API.
let botInfoResolved = false;
let botInfoPromise = null;
async function ensureBotInfo() {
    if (botInfoResolved) return botInfo;
    if (!botInfoPromise) {
        botInfoPromise = (async () => {
            try {
                if (bot && bot.telegram && typeof bot.telegram.getMe === 'function') {
                    const info = await bot.telegram.getMe();
                    if (info && info.first_name) {
                        botInfo = info;
                        botInfoResolved = true;
                    }
                }
            } catch (e) {
                console.error('Error resolviendo botInfo en ensureBotInfo:', e?.message || e);
            }
            return botInfo;
        })();
    }
    return botInfoPromise;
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

// Notifica a los subadmins con rol session_exporter el botón para ver las apuestas de una sesión cerrada
async function notifySessionExporters(session) {
    try {
        await ensureBotRolesCache();
    } catch (e) {
        console.error('Error refrescando cache de roles para notificar session_exporters:', e?.message || e);
    }
    const region = regionMap[session.lottery];
    const { count } = await supabase
        .from('bets')
        .select('*', { count: 'exact', head: true })
        .eq('session_id', session.id);
    const hasBets = (count || 0) > 0;

    for (const adminId of botRolesCache.sessionExporters) {
        try {
            // El botón solo se envía si hay apuestas. El superadmin no hace excepción:
            // solo entra en este bucle si tiene el privilegio session_exporter (es la
            // audiencia), así que no hace falta ninguna comprobación de rol aparte.
            const showButton = hasBets;

            const text =
                `📊 <b>Jugadas</b>\n\n` +
                `🎰 ${region?.emoji || '🎰'} <b>${escapeHTML(session.lottery)}</b> · <b>${escapeHTML(session.time_slot)}</b>\n` +
                `📅 ${session.date}\n\n` +
                (showButton
                    ? `Pulsa el botón para ver las apuestas de la sesión.`
                    : `📭 No hubo apuestas en esta sesión.`);

            await bot.telegram.sendMessage(adminId, text, {
                parse_mode: 'HTML',
                reply_markup: showButton
                    ? Markup.inlineKeyboard([
                        [Markup.button.url('👁️ Ver apuestas de la sesión', await buildSessionExportUrl(session.id))]
                    ]).reply_markup
                    : undefined
            });
        } catch (e) {
            console.error(`Error notificando session_exporter ${adminId}:`, e?.message || e);
        }
    }
}

// ========== JUGADAS DEL DÍA (REPORTE DIARIO A ADMINS) ==========
// Genera/lee el token diario (app_config: daily_report_token_{date}) y arma el enlace
// del endpoint /reporte-dia/{date} reutilizando el parámetro oculto con el nombre del bot.
async function buildDailyReportUrl(date) {
    await ensureBotInfo();

    // Se reutiliza el token del día si ya existe para que el primer enlace siga válido.
    const configKey = `daily_report_token_${date}`;
    const { data: existing } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', configKey)
        .single();

    let token = existing?.value || null;
    if (!token) {
        token = generateSessionExportToken();
        await supabase
            .from('app_config')
            .upsert({ key: configKey, value: token }, { onConflict: 'key' });
    }

    const param = encodeURIComponent(getBotUsernameParam());
    return `${WEBAPP_URL}/reporte-dia/${date}?${param}=${token}`;
}

// Indica si hubo al menos una apuesta en cualquier sesión de la fecha dada
async function dayHasBets(date) {
    try {
        const { data: sessionsRaw, error: sessionsError } = await supabase
            .from('lottery_sessions')
            .select('id')
            .eq('date', date);
        if (sessionsError) {
            console.error('Error cargando sesiones del día (reporte diario):', sessionsError?.message || sessionsError);
            return true;
        }
        const sessionIds = (sessionsRaw || []).map(s => s.id);
        if (sessionIds.length === 0) return false;

        const { data: betsRaw, error: betsError } = await supabase
            .from('bets')
            .select('id')
            .in('session_id', sessionIds)
            .limit(1);
        if (betsError) {
            console.error('Error cargando apuestas del día (reporte diario):', betsError?.message || betsError);
            return true;
        }
        return (betsRaw || []).length > 0;
    } catch (e) {
        console.error('Excepción verificando apuestas del día (reporte diario):', e?.message || e);
        return true;
    }
}

// Envía el reporte del día que acaba de terminar a superadmins y session_exporters
async function notifyDailyBetsReport() {
    try {
        await ensureBotRolesCache();
    } catch (e) {
        console.error('Error refrescando cache de roles para el reporte diario:', e?.message || e);
    }

    const reportDate = moment.tz(TIMEZONE).subtract(1, 'day').format('YYYY-MM-DD');
    const readableDate = moment.tz(TIMEZONE).subtract(1, 'day').format('DD/MM/YYYY');

    const recipients = [...new Set([...ADMIN_IDS, ...botRolesCache.sessionExporters])];

    const hasBets = await dayHasBets(reportDate);

    const showButton = hasBets;
    const text =
        `📊 <b>Jugadas del día</b>\n\n` +
        `📅 ${readableDate}\n\n` +
        (showButton
            ? `Pulsa el botón para ver el resumen del día.`
            : `📭 No hubo apuestas en este día.`);

    const replyMarkup = showButton
        ? Markup.inlineKeyboard([
            [Markup.button.url('👁️ Ver resumen del día', await buildDailyReportUrl(reportDate))]
        ]).reply_markup
        : undefined;

    for (const adminId of recipients) {
        try {
            await bot.telegram.sendMessage(adminId, text, {
                parse_mode: 'HTML',
                reply_markup: replyMarkup
            });
        } catch (e) {
            console.error(`Error enviando reporte diario a ${adminId}:`, e?.message || e);
        }
    }
}

async function getBonusCupDefault() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'bonus_cup_default')
        .single();
    return data ? parseFloat(data.value) : 0;
}

function formatReferralPercent(rate) {
    const percent = rate * 100;
    // Si es entero, lo mostramos sin decimales
    if (Number.isInteger(percent)) return percent.toString();
    // Si no, redondeamos a 2 decimales y eliminamos ceros sobrantes
    return parseFloat(percent.toFixed(2)).toString();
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

// Monto en CUP/USD de un item de apuesta (acepta {cup,usd} o {currency,amount})
function itemMontoCup(item) {
    if (item && item.cup !== undefined) return parseFloat(item.cup) || 0;
    return (item && String(item.currency).toUpperCase() === 'CUP') ? (parseFloat(item.amount) || 0) : 0;
}
function itemMontoUsd(item) {
    if (item && item.usd !== undefined) return parseFloat(item.usd) || 0;
    return (item && String(item.currency).toUpperCase() === 'USD') ? (parseFloat(item.amount) || 0) : 0;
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

function formatBotDisplayName(name) {
    const display = name || '4pu3$t4$_Qva';
    return display.endsWith('®') ? display : display + '®';
}

// Emoji del turno (sesión) a mostrar detrás del nombre de la lotería en
// "Mis jugadas". Espejo de turnEmoji() de backend.js; si no se conoce el turno
// no se pone ningún emoji (el mensaje queda como siempre).
function turnEmoji(slot) {
    const s = String(slot || '').toLowerCase();
    if (s.includes('mañana')) return '🌅';
    if (s.includes('tarde')) return '☀️';
    if (s.includes('noche')) return '🌙';
    return '';
}

async function buildLastBetsText(bets) {
    // La apuesta solo guarda session_id: hay que leer el turno de la sesión para
    // poder colocar su emoji detrás del nombre de la lotería. Una sola consulta con los
    // session_id distintos, nunca una por apuesta.
    const sessionIds = [...new Set((bets || []).map(b => b.session_id).filter(Boolean))];
    const slotBySession = {};
    if (sessionIds.length) {
        const { data: sessions } = await supabase
            .from('lottery_sessions')
            .select('id, time_slot')
            .in('id', sessionIds);
        (sessions || []).forEach(s => { slotBySession[s.id] = s.time_slot; });
    }

    let text = '📋 <b>Tus últimas 5 jugadas:</b>\n\n';

    bets.forEach((b, i) => {
        const created = moment(b.placed_at).tz(TIMEZONE).format('DD/MM/YYYY hh:mm A');
        const edited = b.updated_at && new Date(b.updated_at) - new Date(b.placed_at) > 60000
            ? moment(b.updated_at).tz(TIMEZONE).format('hh:mm A')
            : null;
        const turn = turnEmoji(b.session_id != null ? slotBySession[b.session_id] : null);
        const lottery = escapeHTML(b.lottery || '-');
        const betType = escapeHTML(formatBetTypeLabel(b.bet_type) || '-');
        const rawTextLines = String(b.raw_text || '')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => escapeHTML(line.replace(/\s+/g, ' ')));
        const rawText = rawTextLines.length ? rawTextLines.join('\n') : '-';
        const cup = (parseFloat(b.cost_cup) || 0).toFixed(2);
        const usd = (parseFloat(b.cost_usd) || 0).toFixed(2);

        text += `<b>${i + 1}.</b>\n` +
            `<pre>Lotería    : ${lottery}${turn ? ' ' + turn : ''}\nTipo       : ${betType}\nJugada:\n${rawText}\nMonto      : ${cup} CUP / ${usd} USD\nRegistrada : ${created}` +
            (edited ? `\nEditada    : ${edited}` : '') +
            `</pre>\n`;
    });

    text += '¿Quieres ver más? Puedes consultar el historial completo en la Web-App.';
    return text;
}

function buildDepositApprovedMessage({ depositedAmountText, creditedAmount, creditedCurrency, isPrincipal = false, includeUsdFollowup = false, bonusMovedCup = 0, showBonusMovedNotice = false }) {
    const currencySymbol = creditedCurrency === 'CUP' ? '🇨🇺' : '💵';
    // Cualquier depósito que no sea en USD (CUP, USDT, TRX, MLC): el monto se
    // acredita en CUP, pero el texto dice "saldo principal" en vez de "saldo CUP".
    const destinationLabel = isPrincipal ? 'principal' : creditedCurrency;
    let text =
        `✅ <b>Depósito aprobado</b>\n\n` +
        `💰 Monto depositado: ${depositedAmountText}\n` +
        `${currencySymbol} ${Math.round(creditedAmount * 100) / 100 === 1.00 ? 'Se acreditó' : 'Se acreditaron'} ${creditedAmount.toFixed(2)} ${creditedCurrency} a tu saldo ${destinationLabel}.\n`;

    if (includeUsdFollowup) {
        text += `ℹ️ Con tu saldo USD también puedes transferir en CUP; además retirar en CUP, USDT, TRX o MLC según los métodos disponibles.\n`;
    }

    if (bonusMovedCup > 0) {
        text += `🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
    } else if (showBonusMovedNotice) {
        text += `🎁 Tu bono de bienvenida se ha movido a tu saldo principal.\n`;
    }

    text += `\n\n¡Gracias por confiar en nosotros!`;
    return text;
}

async function safeEdit(ctx, text, keyboard = null) {
    try {
        if (ctx.callbackQuery) {
            await ctx.editMessageText(text, {
                parse_mode: 'HTML',
                reply_markup: keyboard?.reply_markup
            });
        } else {
            await ctx.reply(text, {
                parse_mode: 'HTML',
                reply_markup: keyboard?.reply_markup
            });
        }
    } catch (err) {
        console.warn('Error en safeEdit, enviando nuevo mensaje:', err.message);
        try {
            await ctx.reply(text, {
                parse_mode: 'HTML',
                reply_markup: keyboard?.reply_markup
            });
        } catch (e) {}
    }
}

function clearPendingFlow(session) {
    const pendingKeys = [
        'supportReplyTo', 'supportReplyMessageId',
        'awaitingBet', 'betType', 'lottery', 'sessionId', 'pendingBetOverride', 'pendingMaxedOverride',
        'awaitingDepositPhoto', 'awaitingDepositAmount', 'depositMethod', 'depositPhotoBuffer',
        'awaitingWithdrawAmount', 'withdrawMethod', 'withdrawAmount', 'withdrawCurrency',
        'awaitingWithdrawWallet', 'withdrawWallet',
        'awaitingWithdrawNetwork', 'withdrawNetwork',
        'awaitingWithdrawAccount',
        'awaitingTransferTarget', 'transferTarget', 'awaitingTransferAmount',
        'adminAction', 'adminStep',
        'adminTempName', 'adminTempCurrency', 'adminTempCard',
        'editMethodId', 'editMethodType', 'editStep', 'editField',
        'priceStep', 'priceTempMultiplier', 'priceTempMinCup',
        'minStep', 'minTempCup', 'minTempUsd', 'maxTempCup',
        'winningSessionId',
        'withdrawRequest',
        'withdrawFlowAllowed'
        ,'withdrawTemplateKey'
    ];

    let cleared = false;
    for (const key of pendingKeys) {
        if (Object.prototype.hasOwnProperty.call(session, key)) {
            delete session[key];
            cleared = true;
        }
    }
    return cleared;
}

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

// ========== RETIRO: PLANTILLAS POR MONEDA ==========
// Las plantillas fiat interpulan {cardPrompt} y {confirmPrompt} con la
// "Instrucción/número" y "Número a confirmar/red" que el administrador define
// en el método. Si esas instrucciones están en blanco, se omite su panel/texto
// y se usa un prompt genérico (ver emptyInstruction y getWithdrawalTemplate).
const withdrawalTemplates = {
    CUP: {
        messages: [
            "Retiro CUP\nMínimo: {min} CUP\n\n\n\n{cardPrompt}",
            "Retiro CUP\n\n\n\n{confirmPrompt}",
            "Retiro CUP\nMínimo: {min} CUP\n🇨🇺 CUP real disponible: {balance}\n\n\n\nEscribe el monto que deseas retirar en CUP (ej: 1000 para 1000 CUP)."
        ]
    },
    USDT: {
        messages: [
            "Retirar USDT\nMínimo: {min} {currency}\n\n\n\nPor favor, ingresa tu wallet USDT",
            "Retirar USDT\n\n\n\nIndica tu red\nAhora, por favor, escribe la red que usarás (ej: TRC-20, BEP-20, etc. Asegúrate de usar la red correcta para evitar pérdidas)",
            "Retirar USDT\nMínimo: {min} {currency}\n🪙 USDT real disponible: {balance}\n\n\n\nEscribe el monto que deseas retirar en {currency} (ej: 10 para 10 {currency})."
        ]
    },
    USD: {
        messages: [
            "Retiro USD\nMínimo: {min} USD\n\n\n\n{cardPrompt}",
            "Retiro USD\n\n\n\n{confirmPrompt}",
            "Retiro USD\nMínimo: {min} USD\n💵 USD real disponible: {balance}\n\n\n\nEscribe el monto que deseas retirar en USD (ej: 10 para 10 USD)."
        ]
    },
    TRX: {
        messages: [
            "Retirar TRX\nMínimo: {min} {currency}\n\n\n\nPor favor, ingresa tu wallet TRX",
            "Retirar TRX\n\n\n\nIndica tu red\nAhora, por favor, escribe la red que usarás (ej: TRC-20. Asegúrate de usar la red correcta para evitar pérdidas)",
            "Retirar TRX\nMínimo: {min} {currency}\n🪙 TRX real disponible: {balance}\n\n\n\nEscribe el monto que deseas retirar en {currency} (ej: 100 para 100 {currency})."
        ]
    },
    MLC: {
        messages: [
            "Retiro MLC\nMínimo: {min} MLC\n\n\n\n{cardPrompt}",
            "Retiro MLC\n\n\n\n{confirmPrompt}",
            "Retiro MLC\nMínimo: {min} MLC\n🏦 MLC real disponible: {balance}\n\n\n\nEscribe el monto que deseas retirar en MLC (ej: 10 para 10 MLC)."
        ]
    }
    // Puedes agregar más monedas siguiendo el mismo patrón
};

// Indica si una instrucción del método está en blanco (vacía o 'ninguno'),
// caso en el que se omitirá su panel en la web y su paso/texto en el bot.
function emptyInstruction(value) {
    if (!value) return true;
    const trimmed = String(value).trim();
    return !trimmed || /^ninguno$/i.test(trimmed);
}

// Construye plantillas por defecto con el mismo formato que las plantillas definidas
function buildFallbackWithdrawalTemplates(method, balance, min, currencyLabel) {
    const cur = (currencyLabel || method?.currency || '').toString().trim();
    const label = cur || 'CUP';

    // Para cripto pedir wallet primero; para no-cripto pedir tarjeta/dato primero
    const isCrypto = ['USDT', 'TRX'].includes(canonicalizeCurrency(cur));

    if (isCrypto) {
        return [
            `Retirar ${label}\nMínimo: ${min} ${label}\n\n\nPor favor, ingresa tu wallet ${label}`,
            `Retirar ${label}\n\n\nIndica tu red\nAhora, por favor, escribe la red que usarás (ej: TRC-20, BEP-20, etc.).`,
            `Retirar ${label}\nMínimo: ${min} ${label}\n🪙 ${label} real disponible: ${balance}\n\n\nEscribe el monto que deseas retirar en ${label} (ej: 10 para 10 ${label}).`
        ];
    }

    // No-cripto (CUP, USD, MLC)
    return [
        `Retiro ${label}\nMínimo: ${min} ${label}\n\n\nPor favor, ingresa tu tarjeta ${label}`,
        `Retiro ${label}\n\n\nIndica tu móvil a confirmar`,
        `Retiro ${label}\nMínimo: ${min} ${label}\n${label === 'CUP' ? '🇨🇺 ' : ''}${label} real disponible: ${balance}\n\n\nEscribe el monto que deseas retirar en ${label} (ej: 600 para 600 ${label}).`
    ];
}

function getWithdrawalTemplate(currency, balance, min, currencyLabel, method) {
    // Normalize the incoming currency value to a canonical token (e.g. 'usd','USD','USD-TRC20' -> 'USD')
    const key = canonicalizeCurrency(String(currency || ''));
    // Only use exact key matches from the user's templates. Avoid fallback to other templates.
    const tpl = withdrawalTemplates[key];

    if (!tpl || !Array.isArray(tpl.messages)) return null;
    const label = currencyLabel || key;

    // Instrucciones definidas por el administrador en el método. Si están en
    // blanco ('', espacios o 'ninguno') se omite su texto y el paso se salta.
    // Se muestra únicamente lo escrito en el método, sin prefijos automáticos.
    const cardText = (method && !emptyInstruction(method.card)) ? String(method.card).trim() : '';
    const confirmText = (method && !emptyInstruction(method.confirm)) ? String(method.confirm).trim() : '';

    const cardPrompt = cardText;
    const confirmPrompt = confirmText;

    return tpl.messages.map(m => (m || '')
        .replace(/{balance}/g, typeof balance !== 'undefined' ? String(balance) : '0.00')
        .replace(/{min}/g, typeof min !== 'undefined' ? String(min) : String(tpl.minimum || '0'))
        .replace(/{currency}/g, label)
        .replace(/{card}/g, cardText)
        .replace(/{confirm}/g, confirmText)
        .replace(/{cardPrompt}/g, cardPrompt)
        .replace(/{confirmPrompt}/g, confirmPrompt)
    );
}

function canonicalizeCurrency(currency) {
    if (!currency) return '';
    // Toma el primer token alfanumérico y retorna en mayúsculas (quita emojis/puntuación)
    const raw = String(currency).trim();
    const match = raw.match(/[A-Za-z0-9]+/);
    return match ? match[0].toUpperCase() : raw.toUpperCase();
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
        console.error('[Tasas] Error guardando MLC:', error.message);
        return { ok: false, error };
    }
    return { ok: true };
}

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

// ========== FETCH EXCHANGE RATES FROM EL TOQUE ==========
const ELTOQUE_BASE = 'https://eltoque.com';

async function fetchElToqueRates(retries = 3, baseDelay = 3000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`[ElToque] Fetching rates from elTOQUE (intento ${attempt}/${retries})...`);

            const resp = await axios.get(`${ELTOQUE_BASE}/tasas-de-cambio-cuba`, {
                timeout: 20000,
                decompress: true,
                validateStatus: status => status < 400 || status === 403,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                    'Accept-Language': 'es-CU,es;q=0.9,en;q=0.8',
                    'Accept-Encoding': 'gzip, deflate, br',
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache',
                    'Sec-Ch-Ua': '"Not/A)Brand";v="99", "Google Chrome";v="127", "Chromium";v="127"',
                    'Sec-Ch-Ua-Mobile': '?0',
                    'Sec-Ch-Ua-Platform': '"Windows"',
                    'Sec-Fetch-Dest': 'document',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'none',
                    'Sec-Fetch-User': '?1',
                    'Upgrade-Insecure-Requests': '1'
                }
            });

            if (resp.status === 403) {
                const snippet = (resp.data || '').substring(0, 800);
                console.error(`[ElToque] HTTP 403 - Cloudflare bloqueó la solicitud. Body: ${snippet}`);
                if (attempt < retries) {
                    const delay = baseDelay * Math.pow(2, attempt - 1);
                    console.log(`[ElToque] Reintentando en ${delay}ms...`);
                    await new Promise(r => setTimeout(r, delay));
                    continue;
                }
                return null;
            }

            const html = resp.data;

            // Try multiple markers to extract JSON data
            const markers = ['__NEXT_DATA__', '"trmiExchange":', '"exchange":', 'window.__INITIAL_STATE__', 'window.__NUXT__'];
            let parsed = null;

            for (const marker of markers) {
                const startIdx = html.indexOf(marker);
                if (startIdx === -1) continue;

                const jsonStart = html.indexOf('{', startIdx + marker.length);
                if (jsonStart === -1) continue;

                let depth = 0;
                let jsonEnd = jsonStart;
                for (let i = jsonStart; i < html.length; i++) {
                    const ch = html[i];
                    if (ch === '{') depth++;
                    else if (ch === '}') {
                        depth--;
                        if (depth === 0) {
                            jsonEnd = i + 1;
                            break;
                        }
                    }
                }

                const jsonStr = html.substring(jsonStart, jsonEnd);
                try {
                    parsed = JSON.parse(jsonStr);
                    console.log(`[ElToque] JSON extraído con marker: ${marker}`);
                    break;
                } catch (e) {
                    console.warn(`[ElToque] Error parseando JSON con marker ${marker}: ${e.message}`);
                    continue;
                }
            }

            if (!parsed) {
                console.error('[ElToque] No se pudo extraer JSON con ningún marker conocido');
                if (attempt < retries) {
                    const delay = baseDelay * Math.pow(2, attempt - 1);
                    console.log(`[ElToque] Reintentando en ${delay}ms...`);
                    await new Promise(r => setTimeout(r, delay));
                    continue;
                }
                return null;
            }

            // Navigate possible paths to find statistics
            const stats =
                parsed?.props?.pageProps?.trmiExchange?.data?.api?.statistics ||
                parsed?.data?.api?.statistics ||
                parsed?.statistics ||
                parsed?.data?.statistics;
            if (!stats) {
                console.error('[ElToque] No se encontraron statistics en la estructura JSON');
                if (attempt < retries) {
                    const delay = baseDelay * Math.pow(2, attempt - 1);
                    console.log(`[ElToque] Reintentando en ${delay}ms...`);
                    await new Promise(r => setTimeout(r, delay));
                    continue;
                }
                return null;
            }

            const minMessages =
                parsed?.props?.pageProps?.trmiExchange?.data?.api?.info?.minMessages ||
                parsed?.data?.api?.info?.minMessages ||
                parsed?.info?.minMessages ||
                30;
            const monedasSet = new Set(
                (parsed?.props?.pageProps?.trmiExchange?.data?.monedas ||
                    parsed?.data?.monedas ||
                    parsed?.monedas ||
                    [])
                    .map(m => m.short_db)
            );

            function getRate(currencyKey) {
                const c = stats[currencyKey];
                if (!c) return null;
                if (monedasSet.has(currencyKey)) {
                    return (c.count_messages >= minMessages) ? c.median : c.ema_value;
                }
                return c.median ?? c.ema_value;
            }

            const usd = getRate('USD');
            const mlc = getRate('MLC');
            const usdt = getRate('USDT_TRC20');
            const trx = getRate('TRX');

            console.log(`[ElToque] USD=${usd}, MLC=${mlc}, USDT=${usdt}, TRX=${trx}`);

            return { usd, mlc, usdt, trx };
        } catch (e) {
            console.error(`[ElToque] Error en intento ${attempt}/${retries}:`, e.message);
            if (attempt < retries) {
                const delay = baseDelay * Math.pow(2, attempt - 1);
                console.log(`[ElToque] Reintentando en ${delay}ms...`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }
    console.error('[ElToque] Todos los intentos fallaron.');
    return null;
}
// ========== END FETCH EL TOQUE RATES ==========

// Encuentra el índice del mensaje de tasas más reciente de @eltoquecom.
// Prioriza el marcador "Actualización de tasas" (único y sin ambigüedad) y
// valida que la fecha del mensaje ("Fecha: DD/MM/YYYY") corresponda al día de
// hoy en la zona horaria configurada, para no guardar tasas de días anteriores.
function findLatestRatesMessageIndex(html) {
    const PRIMARY = 'Actualización de tasas';
    const FALLBACKS = ['Tasa representativa', 'tasa representativa'];
    const today = moment.tz(TIMEZONE).format('DD/MM/YYYY');

    const isToday = (snippet) => {
        const dateMatch = snippet.match(/Fecha:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (!dateMatch) return { ok: false, date: null };
        const msgDate = `${dateMatch[1].padStart(2, '0')}/${dateMatch[2].padStart(2, '0')}/${dateMatch[3]}`;
        return { ok: msgDate === today, date: msgDate };
    };

    const occurrences = [];
    let searchFrom = 0;
    while (true) {
        const idx = html.indexOf(PRIMARY, searchFrom);
        if (idx === -1) break;
        occurrences.push(idx);
        searchFrom = idx + PRIMARY.length;
    }

    for (let i = occurrences.length - 1; i >= 0; i--) {
        const snippet = html.substring(occurrences[i], Math.min(occurrences[i] + 800, html.length));
        const { ok, date } = isToday(snippet);
        if (!date) {
            console.warn('[Tasas] Mensaje "Actualización de tasas" sin fecha válida cerca del marcador. Se ignora.');
            continue;
        }
        if (ok) return occurrences[i];
        console.log(`[Tasas] Mensaje de tasas con fecha ${date} (hoy ${today}). Se ignora por no ser de hoy.`);
    }

    for (const marker of FALLBACKS) {
        const idxs = [];
        let searchFrom = 0;
        while (true) {
            const idx = html.indexOf(marker, searchFrom);
            if (idx === -1) break;
            idxs.push(idx);
            searchFrom = idx + marker.length;
        }
        for (let i = idxs.length - 1; i >= 0; i--) {
            const snippet = html.substring(idxs[i], Math.min(idxs[i] + 800, html.length));
            const { ok, date } = isToday(snippet);
            if (ok) return idxs[i];
            if (!date) continue;
            console.log(`[Tasas] Mensaje con marcador "${marker}" tiene fecha ${date} (hoy ${today}). Se ignora.`);
        }
    }
    return -1;
}

// Como findLatestRatesMessageIndex, pero prefiere el mensaje de tasas de HOY que contiene
// la tarjeta de criptomonedas. elTOQUE suele publicar durante el día actualizaciones que
// solo traen informal + oficiales (sin la tarjeta cripto); con el mensaje más reciente el
// OCR tomaría la última imagen equivocada (p. ej. tasas oficiales) y no hallaría USDT/TRX.
function findLatestCryptoRatesMessageIndex(html) {
    const PRIMARY = 'Actualización de tasas';
    const today = moment.tz(TIMEZONE).format('DD/MM/YYYY');

    const isToday = (snippet) => {
        const dateMatch = snippet.match(/Fecha:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (!dateMatch) return false;
        const msgDate = `${dateMatch[1].padStart(2, '0')}/${dateMatch[2].padStart(2, '0')}/${dateMatch[3]}`;
        return msgDate === today;
    };

    const occurrences = [];
    let searchFrom = 0;
    while (true) {
        const idx = html.indexOf(PRIMARY, searchFrom);
        if (idx === -1) break;
        occurrences.push(idx);
        searchFrom = idx + PRIMARY.length;
    }

    // De más reciente a más antiguo
    for (let i = occurrences.length - 1; i >= 0; i--) {
        const idx = occurrences[i];
        const snippet = html.substring(idx, Math.min(idx + 3000, html.length));
        if (!isToday(snippet)) continue;
        if (snippet.includes('criptomonedas')) return idx;
    }

    // Fallback: cualquier mensaje de tasas de hoy
    return findLatestRatesMessageIndex(html);
}

// ========== FETCH TASAS DESDE TELEGRAM @eltoquecom ==========
async function fetchTelegramRates(retries = 2, baseDelay = 2000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`[Telegram] Fetching rates from @eltoquecom (intento ${attempt}/${retries})...`);

            const resp = await axios.get('https://t.me/s/eltoquecom', {
                timeout: 15000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'es-CU,es;q=0.9,en;q=0.8',
                }
            });

            if (resp.status !== 200) {
                console.error(`[Telegram] HTTP ${resp.status}`);
                if (attempt < retries) {
                    await new Promise(r => setTimeout(r, baseDelay * attempt));
                    continue;
                }
                return null;
            }

            const html = resp.data;

            // Buscar el mensaje de tasas más reciente de HOY, priorizando el
            // marcador "Actualización de tasas" y validando la fecha (evita
            // anclar en "Tasa representativa del mercado de criptomonedas").
            const lastIdx = findLatestRatesMessageIndex(html);

            if (lastIdx === -1) {
                console.error('[Telegram] No se encontró mensaje de tasas de HOY en el canal (¿aún no publican? o elTOQUE cambió el formato)');
                if (attempt < retries) {
                    await new Promise(r => setTimeout(r, baseDelay * attempt));
                    continue;
                }
                return null;
            }

            // Tomar una ventana de 2000 caracteres desde el marcador
            const window = html.substring(lastIdx, lastIdx + 2000);

            // Usar regex global para obtener TODOS los matches y quedarnos con el ÚLTIMO (el más reciente)
            function getLastMatch(str, regex) {
                let match = null;
                let lastMatch = null;
                while ((match = regex.exec(str)) !== null) {
                    lastMatch = match;
                }
                return lastMatch;
            }
            const usdMatch = getLastMatch(window, /USD[:\s]*([\d,.]+)\s*CUP/gi);
            const mlcMatch = getLastMatch(window, /MLC[:\s]*([\d,.]+)\s*CUP/gi);
            const eurMatch = getLastMatch(window, /EUR[:\s]*([\d,.]+)\s*CUP/gi);

            const usd = usdMatch ? parseFloat(usdMatch[1].replace(/,/g, '')) : null;
            const mlc = mlcMatch ? parseFloat(mlcMatch[1].replace(/,/g, '')) : null;
            const eur = eurMatch ? parseFloat(eurMatch[1].replace(/,/g, '')) : null;

            console.log(`[Telegram] Tasas extraídas: USD=${usd}, MLC=${mlc}, EUR=${eur}`);

            if (usd == null && mlc == null) {
                console.error('[Telegram] No se pudieron extraer USD ni MLC');
                if (attempt < retries) {
                    await new Promise(r => setTimeout(r, baseDelay * attempt));
                    continue;
                }
                return null;
            }

            return { usd, mlc, eur, usdt: null, trx: null };
        } catch (e) {
            console.error(`[Telegram] Error en intento ${attempt}/${retries}:`, e.message);
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, baseDelay * attempt));
            }
        }
    }
    console.error('[Telegram] Todos los intentos fallaron.');
    return null;
}
// ========== END FETCH TELEGRAM RATES ==========

// ========== FETCH TASAS USDT/TRX POR OCR DE IMÁGENES @eltoquecom ==========
async function fetchOCRRatesFromImage(retries = 2, baseDelay = 2000) {
    if (!OCR_API_KEY) {
        console.warn('[OCR] No hay API key (OCR_API_KEY). Omitiendo OCR.');
        return null;
    }

    let dbUsdt = null, dbTrx = null;
    try {
        const current = await getExchangeRates();
        dbUsdt = current.rate_usdt;
        dbTrx = current.rate_trx;
    } catch (e) {
        console.warn('[OCR] No se pudieron leer tasas actuales:', e.message);
    }

    function isPlausible(currency, value) {
        if (value == null || isNaN(value)) return false;
        // Rechazar siempre valores ≤ 0 (basura obvia)
        if (value <= 0) return false;
        const base = currency === 'USDT' ? dbUsdt : dbTrx;
        // Fallback absolutos muy amplios (red de seguridad)
        const absMin = currency === 'USDT' ? 200 : 5;
        const absMax = currency === 'USDT' ? 2000 : 1000;
        if (value < absMin || value > absMax) return false;
        // Rango dinámico alrededor de BD (±500 o ±100%, el mayor) - SOLO si base es válida
        // ACEPTA si está en rango dinámico O en fallback absoluto (UNIÓN)
        if (base != null && base > 0) {
            const margin = Math.max(500, base * 1.0);
            const dynMin = base - margin;
            const dynMax = base + margin;
            return (value >= dynMin && value <= dynMax) || (value >= absMin && value <= absMax);
        }
        // Sin base válida: solo fallback absoluto
        return true;
    }

    // Normaliza un número que viene del OCR en español: la coma es separador decimal.
    // "690,00" → 690.00 · "1.234,56" → 1234.56 · "690.00" → 690.00
    function normalizeNumber(raw) {
        let s = String(raw == null ? '' : raw).trim();
        if (!s) return null;
        if (s.includes(',')) {
            s = s.replace(/\./g, '').replace(',', '.');
        }
        const val = parseFloat(s);
        return isNaN(val) ? null : val;
    }

    // Entre varios números candidatos, elige el plausible más cercano a la tasa de la BD.
    function pickBest(currency, candidates) {
        const base = currency === 'USDT' ? dbUsdt : dbTrx;
        let best = null, bestDist = Infinity;
        for (const cand of (candidates || [])) {
            const val = normalizeNumber(cand);
            if (val == null || !isPlausible(currency, val)) continue;
            const dist = (base != null && base > 0 && Math.abs(val - base) <= 200) ? Math.abs(val - base) : 0;
            if (dist < bestDist) { best = val; bestDist = dist; }
            else if (best == null) {
                best = val;
                bestDist = Infinity;
            }
        }
        if (best == null) {
            for (const cand of (candidates || [])) {
                const val = normalizeNumber(cand);
                if (val == null || !isPlausible(currency, val)) continue;
                if (best == null || val < best) best = val;
            }
        }
        return best;
    }

    // La tarjeta de elTOQUE es una TABLA (nombres en una columna y precios en CUP en otra),
    // por lo que el regex anterior "USDT <num> CUP" jamás podía coincidir con su layout.
    // Se prueban varias estrategias y cada valor se valida con isPlausible contra la BD.
    function extractCryptoRatesFromOcr(parsedText) {
        const result = { usdt: null, trx: null };
        const text = String(parsedText || '');
        if (!text) return result;

        // 1) Línea a línea (con isTable=true OCR.space devuelve una fila por línea: "USDT (TRC20) 690,00")
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (const line of lines) {
            for (const cur of ['USDT', 'TRX']) {
                const key = cur.toLowerCase();
                if (result[key] != null) continue;
                if (!line.includes(cur)) continue;
                const cands = line.match(/\d[\d.,]*/g);
                if (cur === 'TRX') {
                    const cupCands = (cands || []).map(normalizeNumber).filter(v => v != null && v >= 100 && v <= 500);
                    if (cupCands.length > 0) {
                        result.trx = Math.max(...cupCands);
                        continue;
                    }
                }
                result[key] = pickBest(cur, cands);
            }
        }
        if (result.usdt != null && result.trx != null) return result;

        // 2) Adyacente: primer número plausible que sigue al ticker (aunque haya texto de por medio)
        const flat = text.replace(/\s+/g, ' ').trim();
        for (const cur of ['USDT', 'TRX']) {
            const key = cur.toLowerCase();
            if (result[key] != null) continue;
            const idx = flat.indexOf(cur);
            if (idx === -1) continue;
            const window = flat.substring(idx + cur.length, idx + cur.length + 300);
            const cands = window.match(/\d[\d.,]*/g);
            if (cur === 'TRX') {
                const cupCands = (cands || []).map(normalizeNumber).filter(v => v != null && v >= 100 && v <= 500);
                if (cupCands.length > 0) {
                    result.trx = Math.max(...cupCands);
                    continue;
                }
            }
            result[key] = pickBest(cur, cands);
        }
        if (result.usdt != null && result.trx != null) return result;

        // 3) Posicional: los precios CUP aparecen (tras los nombres) en el MISMO orden que los
        //    tickers. El patrón tolera nombres partidos tipo "B T C".
        const up = flat.toUpperCase();
        const tickerRegex = /(?:\b)?(?:U\s*S\s*D\s*T|T\s*R\s*X|B\s*T\s*C|B\s*N\s*B|E\s*T\s*H|L\s*T\s*C)(?:\b)?/g;
        const tickers = [];
        let lastTickIdx = -1;
        let m;
        while ((m = tickerRegex.exec(up)) !== null) {
            tickers.push(m[0].replace(/\s+/g, '').toUpperCase());
            lastTickIdx = m.index;
        }
        if (tickers.length > 0) {
            const anchor = up.indexOf('ESTABLECIDA');
            const numberSource = anchor !== -1 ? up.substring(anchor) : up.substring(Math.max(0, lastTickIdx));
            const cleanNums = (numberSource.match(/\d[\d.,]*/g) || []).map(normalizeNumber).filter(v => v != null);
            for (const cur of ['USDT', 'TRX']) {
                const key = cur.toLowerCase();
                if (result[key] != null) continue;
                const rel = tickers.lastIndexOf(cur);
                if (rel === -1) continue;
                if (rel < cleanNums.length) {
                    const cand = cleanNums[rel];
                    if (isPlausible(cur, cand)) result[key] = cand;
                }
            }
        }

        return result;
    }

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`[OCR] Intento ${attempt}/${retries}: Buscando imágenes en @eltoquecom...`);

            const resp = await axios.get('https://t.me/s/eltoquecom', {
                timeout: 15000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'Accept': 'text/html,application/xhtml+xml',
                    'Accept-Language': 'es-CU,es;q=0.9',
                }
            });

            if (resp.status !== 200) {
                console.error(`[OCR] HTTP ${resp.status}`);
                if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
                continue;
            }

            const html = resp.data;

            const lastIdx = findLatestCryptoRatesMessageIndex(html);

            if (lastIdx === -1) {
                console.error('[OCR] No se encontró mensaje de tasas de HOY en el canal');
                if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
                continue;
            }

            const searchWindow = html.substring(Math.max(0, lastIdx - 8000), lastIdx + 500);
            const imgRegex = /background-image:url\('([^']+)'\)/g;
            const allUrls = [];
            let match;
            while ((match = imgRegex.exec(searchWindow)) !== null) {
                const url = match[1];
                if (url.startsWith('//telegram.org')) continue;
                if (allUrls.includes(url)) continue;
                allUrls.push(url);
            }

            if (allUrls.length === 0) {
                console.error('[OCR] No se encontraron imágenes en el mensaje');
                if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
                continue;
            }

            console.log(`[OCR] ${allUrls.length} imágenes en el mensaje. Procesando solo la última (imagen cripto)...`);

            const imageUrl = allUrls[allUrls.length - 1];
            let foundUsdt = null, foundTrx = null;

            try {
                const ocrResp = await axios.post('https://api.ocr.space/parse/image',
                    new URLSearchParams({
                        url: imageUrl,
                        language: 'spa',
                        OCREngine: '2',
                        isTable: 'true',
                        isOverlayRequired: 'false'
                    }).toString(),
                    {
                        headers: {
                            apikey: OCR_API_KEY,
                            'Content-Type': 'application/x-www-form-urlencoded'
                        },
                        timeout: 30000
                    }
                );

                const ocrData = ocrResp.data;
                if (ocrData.IsErroredOnProcessing) {
                    console.warn('[OCR] Error OCR.space en imagen cripto:', ocrData.ErrorMessage);
                } else {
                    const parsedText = ocrData.ParsedResults?.[0]?.ParsedText || '';
                    if (parsedText) {
                        console.log(`[OCR] Texto OCR (primeros 400): ${parsedText.replace(/\s+/g, ' ').trim().substring(0, 400)}`);
                        const rates = extractCryptoRatesFromOcr(parsedText);
                        if (rates.usdt != null) {
                            foundUsdt = rates.usdt;
                            console.log(`[OCR] USDT encontrado: ${foundUsdt} (imagen cripto)`);
                        } else {
                            console.warn(`[OCR] USDT no detectado en la imagen cripto (base=${dbUsdt})`);
                        }
                        if (rates.trx != null) {
                            foundTrx = rates.trx;
                            console.log(`[OCR] TRX encontrado: ${foundTrx} (imagen cripto)`);
                        } else {
                            console.warn(`[OCR] TRX no detectado en la imagen cripto (base=${dbTrx})`);
                        }
                    } else {
                        console.warn('[OCR] OCR.space no devolvió texto (ParsedText vacío).');
                    }
                }
            } catch (imgErr) {
                console.warn('[OCR] Error procesando imagen cripto:', imgErr.message);
            }

            if (foundUsdt === null && foundTrx === null) {
                console.warn('[OCR] No se encontraron USDT ni TRX en la imagen cripto');
                if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
                continue;
            }

            return { usdt: foundUsdt, trx: foundTrx };
        } catch (e) {
            console.error(`[OCR] Error en intento ${attempt}/${retries}:`, e.message);
            if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
        }
    }

    console.error('[OCR] Todos los intentos fallaron.');
    return null;
}
// ========== END FETCH OCR RATES ==========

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

// ========== FUNCIÓN GETUSER MODIFICADA (AHORA NO ENVÍA BONO DIRECTAMENTE) ==========
async function getUser(telegramId, firstName = '', username = null, ctx = null) {
    try {
        const { data: user, error } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', telegramId)
            .maybeSingle();

        if (error) {
            console.error('Error al consultar usuario:', error);
            return { cup: 0, usd: 0, first_name: firstName, username, telegram_id: telegramId };
        }

        if (user) {
            const updates = {};
            // Sincroniza el @username en AMBOS sentidos: si el usuario cambia su @
            // se guarda el nuevo, y si lo elimina en Telegram se limpia en la BD.
            // Antes la condición exigía un username entrante (username && ...), así
            // que al quitarse el @ se quedaba el valor viejo para siempre y todos
            // los paneles seguían mostrando ese @. Ahora los sitios que caen al ID
            // cuando no hay @ pasan a mostrar el ID real.
            if ((user.username || null) !== (username || null)) {
                updates.username = username || null;
            }
            if (firstName && user.first_name !== firstName) {
                updates.first_name = firstName;
            }
            if (Object.keys(updates).length > 0) {
                await supabase.from('users').update(updates).eq('telegram_id', telegramId);
                // Reflejar el cambio en el objeto devuelto para esta misma request.
                Object.assign(user, updates);
            }
            // Migrar bono a saldo principal solo si el usuario ya tuvo depósito aprobado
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
                console.error('Error migrando bono por saldo existente (bot):', e);
            }

            //Migrar bono automáticamente si alcanza el mínimo de depósito en CUP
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
                console.error('Error migrando bono por umbral mínimo (bot):', e);
            }
            return user;
        }

        const currentBonus = await getBonusCupDefault();

        const { data: newUser, error: insertError } = await supabase
            .from('users')
            .insert({
                telegram_id: telegramId,
                first_name: firstName,
                username: username,
                cup: 0,
                usd: 0,
                bonus_cup: currentBonus,
                created_at: new Date()
            })
            .select()
            .single();

        if (insertError) {
            console.error('Error al crear usuario:', insertError);
            const { data: retryUser } = await supabase
                .from('users')
                .select('*')
                .eq('telegram_id', telegramId)
                .maybeSingle();
            if (retryUser) return retryUser;
            return { cup: 0, usd: 0, bonus_cup: BONUS_CUP_DEFAULT, first_name: firstName, username, telegram_id: telegramId };
        }

        if (ctx?.session) {
            ctx.session.isNewUser = true;
            // Si el usuario fue eliminado previamente por un admin, queda bloqueado
            // hasta que toque /start (solo entonces recibe bienvenida + bono).
            try {
                const { data: deletedRec } = await supabase
                    .from('deleted_users')
                    .select('telegram_id')
                    .eq('telegram_id', telegramId)
                    .maybeSingle();
                if (deletedRec) ctx.session.isDeletedUser = true;
            } catch (e) {
                console.error('Error consultando deleted_users:', e);
            }
        }

        return newUser;
    } catch (e) {
        console.error('Error inesperado en getUser:', e);
        return { cup: 0, usd: 0, bonus_cup: 0, first_name: firstName, username, telegram_id: telegramId };
    }
}

//---------- Cambios hechos por Luis David ----------//
// Nueva funcion para obtener el minimo de transferencia 

// ========== FUNCIÓN PARA OBTENER MÍNIMO DE TRANSFERENCIA (admin o fallback) ==========
async function getTransferMin(currency) {
    try {
        const key = currency === 'CUP' ? 'transfer_min_cup' : 'transfer_min_usd';
        const { data: cfg } = await supabase
            .from('app_config')
            .select('value')
            .eq('key', key)
            .single();
        if (cfg && cfg.value !== null && !isNaN(parseFloat(cfg.value))) {
            return parseFloat(cfg.value);
        }
    } catch (e) {}

    try {
        if (currency === 'CUP') return await getMinDepositCUP();
        if (currency === 'USD') return await getMinDepositUSD();
    } catch (e) {}

    return null;
}

async function getReferralCommissionRate() {
    const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'referral_commission_rate')
        .single();
    return data ? parseFloat(data.value) : 0;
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

        console.log(`[Tasas ElToque] Mínimos de depósito actualizados (base: ${cupMin} CUP)`);
    } catch (e) {
        console.error('[Tasas ElToque] Error al actualizar mínimos de depósito:', e.message);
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

// Une una lista separando por comas y añade "y" antes del último elemento.
// Ej: [1] → "1" · [1, 2] → "1 y 2" · [1, 2, 3] → "1, 2 y 3"
function joinListWithY(arr) {
    if (arr.length === 0) return '';
    if (arr.length === 1) return String(arr[0]);
    if (arr.length === 2) return `${arr[0]} y ${arr[1]}`;
    return `${arr.slice(0, -1).join(', ')} y ${arr[arr.length - 1]}`;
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
// aviso de cancelación en singular o plural según cuántos números se omitieron.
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

// Re-valida que los montos de los items (ya recortados) no superen el límite
// máximo cuando se suman a las apuestas YA REGISTRADAS en BD para ese
// usuario/sesión/tipo. Cubre el caso: web registró directo (sin modal) y
// luego el bot confirma un modal pendiente por el mismo número, lo que
// provocaría sobreapuesta (p.ej. 900 web + 1000 bot > 1000 límite).
async function checkExistingBetLimits({ items, betType, sessionId, userId, maxCup, maxUsd }) {
    if (!sessionId || !userId) return { ok: true };
    if (maxCup === null && maxUsd === null) return { ok: true };

    const numOf = (item) => betType === 'parle'
        ? (typeof normalizeParleValue === 'function' ? normalizeParleValue(item.numero) : item.numero) || item.numero
        : item.numero;
    const cupOf = (item) => item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
    const usdOf = (item) => item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);

    // Agrupar items por número (lo que se va a apostar ahora, ya recortado)
    const itemTotals = {};
    for (const item of items || []) {
        const num = String(numOf(item));
        if (!itemTotals[num]) itemTotals[num] = { cup: 0, usd: 0 };
        itemTotals[num].cup += cupOf(item);
        itemTotals[num].usd += usdOf(item);
    }

    // Consultar bets existentes del mismo usuario/sesión/tipo en BD
    let existingTotals = {};
    try {
        const { data: existingBets } = await supabase
            .from('bets')
            .select('items')
            .eq('user_id', userId)
            .eq('session_id', sessionId)
            .eq('bet_type', betType);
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
        return { ok: true }; // fail-open: no bloquear por error de BD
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

// Números excedidos que NO admiten más monto porque el tope ya se consumió
// entero: máximo − (otras jugadas + esta apuesta en edición) = 0. Para esos el
// recorte no deja hueco, así que hay que preguntarle al usuario y, al continuar,
// descartar el número y aplicar el resto de la jugada. Espejo de la función de
// backend.js.
// A diferencia de `alreadyMaxed` (que juzga el número entero), aquí el desglose es
// POR MONEDA: un número puede estar al tope en CUP y aún tener hueco en USD, y en
// ese caso solo se descarta su porción en CUP.
// Devuelve { cup: [...], usd: [...] } con los números sin cupo libre por moneda.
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
// (CUP primero, luego USD) y SIN emoji inicial. Espejo de backend.js.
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

// ========== HELPER: Mensaje específico para resolución cruzada Web → Bot ==========
// Construye "❌ El/La [tipo] XX ya fue/fueron apostado/a a su máximo permitido de X.XX [CUP/USD]."
// usando los números que intersectan entre la apuesta pendiente del bot y el canon resuelto por la web.
function buildCrossResolvedMessage(botItems, betType, exceedData, webCanonSet) {
    if (!botItems || !exceedData || !webCanonSet || webCanonSet.size === 0) {
        return '❌ Esta apuesta ya fue completada desde la Web-App.';
    }

    // El sustantivo según el tipo de apuesta
    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : formatBetTypeLabel(betType).toLowerCase();
    const nounPlural = typeNoun === 'número' ? 'números' : typeNoun === 'centena' ? 'centenas' : `${typeNoun}s`;

    // Filtrar items que intersectan con lo resuelto por web
    const canonOf = (item) => {
        if (betType === 'parle') {
            return normalizeParleValue(item.numero) || item.numero;
        }
        return item.numero;
    };
    const filteredItems = botItems.filter(item => webCanonSet.has(String(canonOf(item))));

    // Usar módulo compartido para agrupar por canon y moneda
    const { cupNums, usdNums } = canonizeItemsForCrossResolution(filteredItems, betType);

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

    const sentences = [];
    if (exceedData.maxCup !== null && exceedData.maxCup !== undefined && cupNums.size > 0) {
        const s = sentenceFor(cupNums, exceedData.maxCup, 'CUP');
        if (s) sentences.push(s);
    }
    if (exceedData.maxUsd !== null && exceedData.maxUsd !== undefined && usdNums.size > 0) {
        const s = sentenceFor(usdNums, exceedData.maxUsd, 'USD');
        if (s) sentences.push(s);
    }

    return sentences.length > 0 ? `❌ ${sentences.join(' ')}` : '❌ Esta apuesta ya fue completada desde la Web-App.';
}

// Texto del aviso cuando hay números ya apostados a su máximo y al menos otro
// número aprovechable. Una frase por moneda (CUP primero, luego USD) y la
// pregunta. Espejo de backend.js; en el bot siempre es apuesta nueva, así que el
// llamador pasa { esEdicion: false } para que pregunte por "la apuesta".
function maxedNoticeText(betType, maxed, exceedData, { esEdicion = true } = {}) {
    const sentences = maxedSentences(betType, maxed, exceedData);
    if (sentences.length === 0) return null;
    const pregunta = esEdicion
        ? '¿Deseas continuar con la edición?'
        : '¿Deseas continuar con la apuesta?';
    return `${sentences.map(s => `⚠️ ${s}`).join(' ')}\n\n${pregunta}`;
}

// Aviso que NO pregunta (❌): se usa cuando todos los números de la línea ya
// están apostados a su máximo, así que no queda nada aplicable. Espejo de
// backend.js.
function maxedNoticeBlock(betType, maxed, exceedData) {
    const sentences = maxedSentences(betType, maxed, exceedData);
    if (sentences.length === 0) return '❌ No se pudo aplicar la apuesta.';
    return `❌ ${sentences.join(' ')}`;
}

// Aviso ❌ de "ya apostado a su máximo" a partir de un `exceedData` FRESCO
// (recién leído de BD). Devuelve null si ningún número quedó realmente en su
// tope —p. ej. solo excede pero aún tiene cupo—, para que el llamador use el
// mensaje genérico. Se usa al confirmar los modales del bot cuando la BD cambió
// mientras estaban abiertos (apuesta directa desde la web en el mismo contexto).
function maxedBlockFromExceedData(betType, exceedData) {
    const maxed = maxedExceeders(exceedData, null);
    if (maxed.cup.length === 0 && maxed.usd.length === 0) return null;
    return maxedNoticeBlock(betType, maxed, exceedData);
}

// ========== COLOCAR LA JUGADA Y CONFIRMAR ==========
// Debita saldos, registra la apuesta, procesa la comisión de referido y confirma.
// Se usa tanto en el flujo normal como al confirmar el recorte al máximo permitido.

// Devuelve el sustantivo correcto para referirse a los tipos de apuesta
// excedidos: números (fijo/corridos), centenas y/o parlets. El artículo va
// incluido. El singular va en minúscula porque se usa dentro de una frase en
// medio del texto; el plural conserva la mayúscula porque siempre abre la frase.
// `singular` fuerza el singular aunque se combinen varios tipos, que es lo que
// hace falta cuando el aviso habla de un único número de la jugada.
// Las apuestas son de un solo tipo, así que los llamantes siempre pasan un
// array con un elemento; las combinaciones de 2 y 3 tipos son defensivas.
function overLimitTypePhrase(betTypes, { singular = false } = {}) {
    const unique = [...new Set((betTypes || []).map(t => String(t || '').toLowerCase()))];
    const withArticles = [];
    if (unique.includes('fijo') || unique.includes('corridos')) withArticles.push('números');
    if (unique.includes('centena')) withArticles.push('centenas');
    if (unique.includes('parle')) withArticles.push('parlets');
    if (withArticles.length === 0) return singular ? 'el número' : 'números';
    if (singular) {
        const one = withArticles[0];
        const noun = one.replace(/s$/, '');
        return (one === 'centenas' ? 'la ' : 'el ') + noun;
    }
    if (withArticles.length === 1) {
        return withArticles[0] === 'centenas' ? 'Las centenas' : `Los ${withArticles[0]}`;
    }
    if (withArticles.length === 2) {
        const first = withArticles[0] === 'centenas' ? 'Las centenas' : `Los ${withArticles[0]}`;
        return `${first} y ${withArticles[1]}`;
    }
    return 'Los números, centenas y parlets';
}

// Números de la jugada que excedieron el máximo y por lo tanto van a recortarse
// u omitirse. Se cruza exceedData con los items reales porque exceedData puede
// traer números de otras apuestas. Lo usa la confirmación final para saber si el
// aviso debe ir en singular o en plural.
function exceededNumsInItems(items, betType, exceedData) {
    if (!exceedData) return [];
    const exceeded = new Set([
        ...(exceedData.cupExceeders || []),
        ...(exceedData.usdExceeders || [])
    ].map(String));
    if (exceeded.size === 0) return [];
    const seen = new Set();
    for (const item of items || []) {
        const num = betType === 'parle'
            ? (normalizeParleValue(item.numero) || item.numero)
            : item.numero;
        const key = String(num);
        if (exceeded.has(key)) seen.add(key);
    }
    return [...seen];
}

async function placeBetAndConfirm(ctx, { uid, user, betType, playSessionId, rawText, items, totalCUP, totalUSD, session }) {
    return await withUserBetLock(uid, async () => {
    const cupBalance = parseFloat(user.cup) || 0;
    const usdBalance = parseFloat(user.usd) || 0;
    const bonusBalance = parseFloat(user.bonus_cup) || 0;

    // Si la jugada fue recortada u omitida, el texto almacenado y mostrado debe
    // reflejar exactamente lo jugado, para que los números descartados no
    // reaparezcan al editar o en el historial.
    if ((arguments[1] && (arguments[1].clamped || arguments[1].omitted))) {
        rawText = serializeItemsToText(items, betType);
    }

    if (totalCUP <= 0 && totalUSD <= 0) {
        await ctx.reply('❌ No se detectó monto en CUP ni USD en la jugada.', getMainKeyboard(ctx));
        if (session) delete session.pendingBetOverride;
        return false;
    }

    // Para CUP permitimos combinar saldo principal + bono
    if (totalCUP > 0) {
        const totalAvailableCUP = cupBalance + bonusBalance;
        if (totalAvailableCUP < totalCUP) {
            await ctx.reply('❌ Saldo CUP insuficiente. Por favor, recarga.', getMainKeyboard(ctx));
            if (session) delete session.pendingBetOverride;
            return false;
        }
    }
    if (totalUSD > 0 && usdBalance < totalUSD) {
        await ctx.reply('❌ Saldo USD insuficiente. Por favor, recarga.', getMainKeyboard(ctx));
        if (session) delete session.pendingBetOverride;
        return false;
    }

    // Re-verificar que la sesión siga abierta en la base (el admin o el cron
    // pudieron cerrarla después de elegir la lotería). Evita apostar contra una
    // sesión ya cerrada o no vinculadas a la misma.
    if (!playSessionId) {
        await ctx.reply('❌ No se encontró la sesión de juego activa. Por favor inicia de nuevo con 🎲 Jugar.', getMainKeyboard(ctx));
        if (session) delete session.pendingBetOverride;
        return false;
    }
    const { data: sessionRow, error: openErr } = await supabase
        .from('lottery_sessions')
        .select('id, lottery, status')
        .eq('id', playSessionId)
        .maybeSingle();
    if (openErr || !sessionRow || sessionRow.status !== 'open') {
        // Misma redacción que el guardia de horario (bot.js, flujo awaitingBet).
        // La lotería se toma de la sesión de apuesta o, si faltara, de la propia
        // sesión de juego en la BD: así el aviso oficial se arma siempre y no hay
        // un texto distinto de reserva.
        const scheduleMsg = buildScheduleUnavailableMessage(session?.lottery || sessionRow?.lottery);
        await ctx.reply(
            scheduleMsg || '⏰ <b>Horario no disponible</b>\n\n🔄 Por favor, intenta dentro del horario o elige otra lotería. ¡Te esperamos!',
            { parse_mode: 'HTML', reply_markup: getMainKeyboard(ctx).reply_markup }
        );
        if (session) delete session.pendingBetOverride;
        return false;
    }

    // Preparar objeto de actualización sólo con las monedas que cambian
    const updates = { updated_at: new Date() };
    let bonusUsed = 0;
    let cupDebit = 0;
    if (totalCUP > 0) {
        // Preferir debitar del saldo principal CUP y luego del bono
        cupDebit = Math.min(cupBalance, totalCUP);
        const remaining = totalCUP - cupDebit;
        bonusUsed = remaining > 0 ? remaining : 0;
        updates.cup = Math.max(0, cupBalance - cupDebit);
        if (bonusUsed > 0) {
            updates.bonus_cup = Math.max(0, bonusBalance - bonusUsed);
        }
    }
    if (totalUSD > 0) updates.usd = Math.max(0, usdBalance - totalUSD);

    // placed_at y updated_at se escriben con el MISMO instante para que una jugada recién
    // registrada nunca parezca "editada" (si updated_at lo fija el DEFAULT/trigger de la BD,
    // un desfase de reloj entre el servidor y la base genera falsos positivos).
    const placedAt = new Date();
    const { data: betInserted, error: betError } = await supabase
        .from('bets')
        .insert({
            user_id: uid,
            session_id: playSessionId,
            bet_type: betType,
            items: items,
            cost_cup: totalCUP,
            cost_usd: totalUSD,
            raw_text: rawText,
            lottery: session?.lottery || null,
            bonus_used_cup: bonusUsed,
            placed_at: placedAt,
            updated_at: placedAt
        })
        .select()
        .single();

    if (betError) {
        console.error('Error guardando jugada:', betError);
        await ctx.reply('❌ Error al registrar la jugada. Por favor, intenta de nuevo más tarde.', getMainKeyboard(ctx));
        if (session) delete session.pendingBetOverride;
        return false;
    }

    // Registrar canon resuelto por el bot para invalidación cruzada Web → Bot
    try {
        const cbot = canonizeItems(items || [], betType);
        if (cbot.size > 0) {
            global.resolvedBotCanon.set(Number(uid), { canonSet: cbot, betType, sessionId: playSessionId, lottery: session?.lottery || null, at: Date.now() });
            // Notificar al web para invalide su modal y muestre el monto admisible actualizado
            try {
                if (bot && typeof bot.killBotPendingsByCanon === 'function') {
                    bot.killBotPendingsByCanon(uid, cbot, playSessionId, betType, session?.lottery || null);
                }
            } catch (e) {}
        }
    } catch (e) {}

    // Descontar el saldo SOLO después de que la jugada quedó guardada
    const { error: userUpdateError } = await supabase.from('users').update(updates).eq('telegram_id', uid);
    if (userUpdateError) {
        console.error('Error descontando saldo tras guardar jugada:', userUpdateError);
        await ctx.reply('⚠️ Tu jugada fue registrada, pero ocurrió un error al descontar el saldo. Contacta al administrador.', getMainKeyboard(ctx));
    }

    //---------- Cambios hechos por Luis David -----------//
    // ========== COMISIÓN POR REFERIDO (CON RAMA USD) ==========
    if (betInserted) {
        const { data: userWithRef } = await supabase
            .from('users')
            .select('ref_by')
            .eq('telegram_id', uid)
            .single();

        if (userWithRef && userWithRef.ref_by) {
            const referrerId = userWithRef.ref_by;
            const referrerName = user.first_name || user.username || 'Usuario';
            const referralRate = await getReferralCommissionRate();

            const { data: referrer } = await supabase
                .from('users')
                .select('cup, usd, bonus_cup')
                .eq('telegram_id', referrerId)
                .single();

            if (referrer) {
                // Lógica unificada a CUP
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
                    } else if (hasOnlyBonus) {
                        const minDepositCUP = await getMinDepositCUP();
                        if ((newBonus + commissionCUP) >= minDepositCUP - 0.001) {
                            newCup += newBonus + commissionCUP;
                            bonusMovedCup = newBonus;
                            newBonus = 0;
                        } else {
                            newBonus += commissionCUP;
                            destination = 'bonus_cup';
                        }
                    } else {
                        newCup += commissionCUP;
                    }

                    const updatePayload = { updated_at: new Date() };
                    if (newCup !== (parseFloat(referrer.cup) || 0)) updatePayload.cup = newCup;
                    if (newBonus !== (parseFloat(referrer.bonus_cup) || 0)) updatePayload.bonus_cup = newBonus;
                    if (newCup > (parseFloat(referrer.cup) || 0)) updatePayload.bonus_updated_by_admin = null;

                    await supabase
                        .from('users')
                        .update(updatePayload)
                        .eq('telegram_id', referrerId);

                    let msg = `🔄 Has recibido una referencia\n\n` +
                        `👤 De: ${escapeHTML(referrerName)}\n` +
                        `💰 Monto: ${commissionCUP.toFixed(2)} CUP\n`;
                    if (bonusMovedCup > 0) {
                        msg += `🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
                    } else if (destination === 'bonus_cup') {
                        msg += `🎁 La referencia ha sido añadida a tu bono de bienvenida actual.\n`;
                    } else {
                        msg += `🎁 La referencia ha sido añadida a tu saldo principal.\n`;
                    }
                    msg += `📊 Saldo actualizado.`;

                    try {
                        await bot.telegram.sendMessage(referrerId, msg, { parse_mode: 'HTML' });
                    } catch (e) {
                        console.warn('No se pudo notificar al referidor:', e.message);
                    }

                    await supabase
                        .from('bets')
                        .update({
                            referrer_id: referrerId,
                            commission_amount: commissionCUP,
                            commission_currency: 'CUP',
                            commission_destination: destination,
                            referrer_bonus_before: bonusMovedCup
                        })
                        .eq('id', betInserted.id);
                }
            }
        }
    }

    // Confirmación al usuario
    // Al omitir/recortar números excedidos se muestran solo las jugadas que
    // quedaron, para que la confirmación coincida con lo realmente registrado.
    // El 🍀 de la suerte va siempre al final, después de "¡Buena suerte!",
    // también cuando hubo un arreglo por exceso (los avisos van debajo).
    const overLimitOpts = arguments[1] || {};
    let shownJugadas = rawText;
    let confirmMsg = `✅ <b>Jugada registrada</b>\n\n` +
        `🎰 Lotería: ${escapeHTML(session?.lottery || 'N/D')}\n` +
        `🔢 Tipo: ${escapeHTML(formatBetTypeLabel(betType))}\n` +
        `📋 Jugadas:\n<code>${escapeHTML(shownJugadas)}</code>\n` +
        `💰 Costo: ${totalCUP.toFixed(2)} CUP / ${totalUSD.toFixed(2)} USD\n\n` +
        `¡Buena suerte! 🍀`;
    if (typeof bonusUsed !== 'undefined' && bonusUsed > 0) {
        const remainingBonus = bonusBalance - bonusUsed;
        const esUnSoloCup = Math.abs(bonusUsed - 1) < 1e-6;
        const verboBono = esUnSoloCup ? 'Se usó' : 'Se usaron';
        const articuloBono = esUnSoloCup ? 'el ' : 'los ';
        if (remainingBonus === 0) {
            confirmMsg += `\n\n🎁 ${verboBono} ${articuloBono}${bonusUsed.toFixed(2)} CUP de tu bono.`;
        } else {
            confirmMsg += `\n\n🎁 ${verboBono} ${bonusUsed.toFixed(2)} CUP de tu bono.`;
        }
    }
    // Los avisos de recorte y de omisión concuerdan en número y género con los
    // tipos de apuesta afectados: cuando el aviso habla de un solo número, el
    // sustantivo va en singular y los verbos también ("El número que excedía el
    // máximo se ajustó..."). Sin exceededNums se mantiene el plural de siempre.
    const overLimitSingular = (overLimitOpts.exceededNums || []).length === 1;
    const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    const overLimitPhrase = capitalize(overLimitSingular
        ? overLimitTypePhrase([betType], { singular: true })
        : overLimitTypePhrase([betType]));
    const exceedVerb = overLimitSingular ? 'excedía' : 'excedían';
    if (overLimitOpts.droppedMaxed && overLimitOpts.droppedMaxed.length > 0) {
        // Mismo aviso que la web al confirmar el ⚠️ de números ya al máximo: se
        // registra la apuesta y se dice qué números quedaron fuera por su tope.
        const pluralDropped = overLimitOpts.droppedMaxed.length > 1;
        const singularPhrase = overLimitTypePhrase([betType], { singular: true });
        // En medio de la frase el sustantivo va en minúscula; el verbo concuerda
        // ("se omitió" / "se omitieron"). Mismo texto que el toast de la web.
        const droppedPhrase = pluralDropped
            ? overLimitTypePhrase([betType]).replace(/^./, c => c.toLowerCase())
            : singularPhrase;
        confirmMsg += `\n\n🚫 Se registró la apuesta y ${pluralDropped ? 'se omitieron' : 'se omitió'} ${droppedPhrase} ${joinListWithY(overLimitOpts.droppedMaxed)} por estar ya en su máximo.`;
    } else if (overLimitOpts.clamped) {
        const adjustVerb = overLimitSingular ? 'se ajustó' : 'se ajustaron';
        confirmMsg += `\n\nℹ️ ${overLimitPhrase} que ${exceedVerb} el máximo ${adjustVerb} al monto permitido.`;
    }
    if (overLimitOpts.omitted) {
        const omitVerb = overLimitSingular
            ? (betType === 'centena' ? 'fue omitida' : 'fue omitido')
            : (betType === 'centena' ? 'fueron omitidas' : 'fueron omitidos');
        confirmMsg += `\n\n🚫 ${overLimitPhrase} que ${exceedVerb} el monto máximo ${omitVerb}.`;
    }
    await ctx.reply(confirmMsg, { parse_mode: 'HTML' });

    // Limpiar estado de apuesta
    if (session) {
        delete session.awaitingBet;
        delete session.betType;
        delete session.sessionId;
        delete session.pendingBetOverride;
    }
    return true;
    });
}

// Devuelve {items, ok}. ok=false si algún token de la línea no corresponde al
// tipo de apuesta seleccionado (no se descarta en silencio).
function parseBetLine(line, betType) {
    line = line.trim().toLowerCase();
    if (!line) return { items: [], ok: false };

    const match = line.match(/^([\d\s,xtd]+)\s*(?:con|\*)\s*([0-9.]+)\s*(usd|cup|usdt|trx|mlc)$/i);
    if (!match) return { items: [], ok: false };

    let numerosStr = match[1].trim();
    const montoStr = match[2];
    const moneda = match[3].toLowerCase();

    const numeros = numerosStr.split(/[\s,]+/).filter(n => n.length > 0);
    const montoBase = parseFloat(montoStr);
    if (isNaN(montoBase) || montoBase <= 0) return { items: [], ok: false };

    const resultados = [];

    for (let numero of numeros) {
        const expanded = expandDTNumbers(numero, betType);
        if (expanded.length > 0) {
            for (const expandedNumber of expanded) {
                resultados.push({
                    numero: expandedNumber,
                    usd: moneda === 'usd' ? montoBase : 0,
                    cup: moneda === 'cup' ? montoBase : 0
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
            usd: moneda === 'usd' ? montoBase : 0,
            cup: moneda === 'cup' ? montoBase : 0
        });
    }

    return { items: resultados, ok: true };
}

// ok=true solo si TODAS las líneas son válidas y hay al menos 1 item.
// Si ok=false, igual devuelve los items parciales parseados.
function parseBetMessage(text, betType) {
    const lines = text.split('\n').map(l => l.trim()).filter(l => l);
    const items = [];
    let totalUSD = 0, totalCUP = 0;
    let todasLasLineasOk = true;

    for (const line of lines) {
        const parsedLine = parseBetLine(line, betType);
        if (!parsedLine.ok) {
            todasLasLineasOk = false;
            continue;
        }
        for (const item of parsedLine.items) {
            items.push(item);
            totalUSD += item.usd;
            totalCUP += item.cup;
        }
    }

    return {
        items,
        totalUSD,
        totalCUP,
        ok: todasLasLineasOk && items.length > 0
    };
}

// Convierte los items finales de una jugada (tras omitir/recortar números) de
// vuelta a texto jugada, para que el raw_text almacenado refleje exactamente lo
// jugado. Agrupa por moneda y monto: "90 91 92 con 900 cup".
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

const regionMap = {
    'Florida': { key: 'florida', emoji: '🦩' },
    'Georgia': { key: 'georgia', emoji: '🍑' },
    'Nueva York': { key: 'newyork', emoji: '🗽' }
};

const lotteryVideoMap = {
    florida:  'Assets/FLO.mp4',
    georgia:  'Assets/GA.mp4',
    newyork:  'Assets/NY.mp4'
};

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
    if (now.isSameOrAfter(endTime)) return null;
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

// Para notificaciones automáticas (cron, números ganadores, sesiones…)
async function broadcastToAllUsers(message, parseMode = 'HTML') {
    const { data: users } = await supabase.from('users').select('telegram_id');
    const deliveryErrorsToIgnore = [
        'chat not found', 'bot was blocked by the user',
        'user is deactivated', 'forbidden: bot was blocked by the user'
    ];

    for (const u of users || []) {
        try {
            await bot.telegram.sendMessage(u.telegram_id, message, { parse_mode: parseMode });
            await new Promise(resolve => setTimeout(resolve, 10));
        } catch (e) {
            const errorMessage = (e?.message || '').toLowerCase();
            if (errorMessage.includes('blocked by the user')) {
                await recordBotBlock(u.telegram_id);
            }
            if (!deliveryErrorsToIgnore.some(frag => errorMessage.includes(frag))) {
                console.warn(`Error broadcast a ${u.telegram_id}:`, e.message);
            }
        }
    }
}

// Enviar una foto local a todos los usuarios sin caption
async function broadcastPhotoToAllUsers(photoPath) {
    const { data: users } = await supabase.from('users').select('telegram_id');
    const deliveryErrorsToIgnore = [
        'chat not found', 'bot was blocked by the user',
        'user is deactivated', 'forbidden: bot was blocked by the user'
    ];

    for (const u of users || []) {
        try {
            await bot.telegram.sendPhoto(u.telegram_id, { source: photoPath }, { protect_content: true });
            await new Promise(resolve => setTimeout(resolve, 30));
        } catch (e) {
            const errorMessage = (e?.message || '').toLowerCase();
            if (errorMessage.includes('blocked by the user')) {
                await recordBotBlock(u.telegram_id);
            }
            if (!deliveryErrorsToIgnore.some(frag => errorMessage.includes(frag))) {
                console.warn(`Error enviando foto broadcast a ${u.telegram_id}:`, e.message);
            }
        }
    }
}

// Obtener la ruta de la imagen según lotería, turno y estado
function getSessionImagePath(lottery, timeSlot, status) {
    const lotteryFolder = lottery === 'Nueva York' ? 'Nueva_York' : lottery;
    const slotKey = timeSlot
        .replace(/[🌅☀️🌙]/g, '')
        .trim()
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    const basePath = `Assets/${lotteryFolder}/${lotteryFolder.toLowerCase()}_${slotKey}`;

    if (status === 'open') {
        if (lottery === 'Nueva York' && slotKey === 'manana') {
            const dayOfMonth = new Date().getDate();
            const imageIndex = (dayOfMonth % 2 === 0) ? '' : '1';
            return `${basePath}${imageIndex}_open.jpg`;
        }
        return `${basePath}_open.jpg`;
    } else {
        return `${basePath}_closed.jpg`;
    }
}

// Broadcast personalizado para el admin (no se envía a sí mismo)
async function adminBroadcast(ctx, messageText = null) {
    const { data: users } = await supabase.from('users').select('telegram_id');
    const senderId = ctx.from.id;
    const deliveryErrorsToIgnore = [
        'chat not found', 'bot was blocked by the user',
        'user is deactivated', 'forbidden: bot was blocked by the user'
    ];

    const messageId = ctx.message.message_id;
    const fromChatId = ctx.chat.id;
    const sentMessageIds = [];

    for (const u of users || []) {
        if (u.telegram_id === senderId) continue;

        try {
            let result;
            if (messageText) {
                result = await bot.telegram.sendMessage(u.telegram_id, messageText, { parse_mode: 'HTML', protect_content: true });
            } else {
                result = await ctx.telegram.copyMessage(u.telegram_id, fromChatId, messageId, { protect_content: true });
            }
            if (result && result.message_id) {
                sentMessageIds.push({ chat_id: u.telegram_id, message_id: result.message_id });
            }
            await new Promise(resolve => setTimeout(resolve, 30));
        } catch (e) {
            const errorMessage = (e?.message || '').toLowerCase();
            if (errorMessage.includes('blocked by the user')) {
                await recordBotBlock(u.telegram_id);
            }
            if (!deliveryErrorsToIgnore.some(frag => errorMessage.includes(frag))) {
                console.warn(`Error broadcast a ${u.telegram_id}:`, e.message);
            }
        }
    }

    if (sentMessageIds.length > 0) {
        broadcastMap.set(messageId, sentMessageIds);
    }
}

async function createDepositRequest(userId, methodId, fileBuffer, amountText, currency) {
    const fileName = `deposit_${userId}_${Date.now()}.jpg`;
    const filePath = `deposits/${fileName}`;

    const { error: uploadError } = await supabase.storage
        .from('deposit-screenshots')
        .upload(filePath, fileBuffer, { contentType: 'image/jpeg' });

    if (uploadError) throw new Error('Error al subir captura');

    const { data: { publicUrl } } = supabase.storage
        .from('deposit-screenshots')
        .getPublicUrl(filePath);

    const { data: request, error: insertError } = await supabase
        .from('deposit_requests')
        .insert({
            user_id: userId,
            method_id: methodId,
            screenshot_url: publicUrl,
            amount: parseFloat(amountText) || amountText,
            currency: String(currency || '').toUpperCase(),
            status: 'pending'
        })
        .select()
        .single();

    if (insertError) throw insertError;

    return request;
}

function getMainKeyboard(ctx) {
    const buttons = [
        ['🎲 Jugar', '💰 Mi dinero'],
        ['📋 Mis jugadas', '👥 Referidos'],
        ['❓ Ayuda y Soporte', '🌐 Abrir Web-App'],
        ['❌ Cancelar']
    ];
    if (isAdmin(ctx.from.id) || hasAnyRole(ctx.from.id)) {
        buttons.push(['🔧 Admin']);
    }
    return Markup.keyboard(buttons).resize();
}

function playLotteryKbd() {
    const buttons = [
        [Markup.button.callback('🦩 Florida', 'lot_florida')],
        [Markup.button.callback('🍑 Georgia', 'lot_georgia')],
        [Markup.button.callback('🗽 Nueva York', 'lot_newyork')]
    ];
    return Markup.inlineKeyboard(buttons);
}

function playTypeKbd() {
    const buttons = [
        [Markup.button.callback('🎯 Fijo', 'type_fijo'), Markup.button.callback('🏃 Corridos', 'type_corridos')],
        [Markup.button.callback('💯 Centena', 'type_centena'), Markup.button.callback('🔗 Parlet', 'type_parle')],
        [Markup.button.callback('◀ Volver', 'play')]
    ];
    return Markup.inlineKeyboard(buttons);
}

function myMoneyKbd() {
    const buttons = [
        [Markup.button.callback('📤 Retirar', 'withdraw'), Markup.button.callback('📥 Recargar', 'recharge')],
        [Markup.button.callback('🔄 Transferir', 'transfer')],
        [Markup.button.callback('◀ Volver', 'main')]
    ];
    return Markup.inlineKeyboard(buttons);
}

function adminPanelKbd() {
    const buttons = [
        [
            Markup.button.callback('🎰 Gestionar sesiones', 'admin_sessions'),
            Markup.button.callback('🔢 Publicar ganadores', 'admin_winning')
        ],
        [
            Markup.button.callback('➕ Añadir método DEPÓSITO', 'adm_add_dep'),
            Markup.button.callback('➕ Añadir método RETIRO', 'adm_add_wit')
        ],
        [
            Markup.button.callback('🗑 Eliminar método DEPÓSITO', 'adm_delete_dep'),
            Markup.button.callback('🗑 Eliminar método RETIRO', 'adm_delete_wit')
        ],
        [
            Markup.button.callback('💰 Configurar tasa USD/CUP', 'adm_set_rate_usd'),
            Markup.button.callback('💰 Configurar tasa USDT/CUP', 'adm_set_rate_usdt')
        ],
        [
            Markup.button.callback('💰 Configurar tasa TRX/CUP', 'adm_set_rate_trx'),
            Markup.button.callback('💰 Configurar tasa MLC/CUP', 'adm_set_rate_mlc')
        ],
        [Markup.button.callback('📤 Enviar Actualización', 'adm_send_rate_update')],
        [
            Markup.button.callback('🎲 Configurar precios y pagos', 'adm_set_prices'),
            Markup.button.callback('💰 Mínimos por jugada', 'adm_min_per_bet')
        ],
        [Markup.button.callback('📈 Cambiar % referidos', 'adm_set_referral_rate')],
        [Markup.button.callback('📋 Ver datos actuales', 'adm_view')],
        [Markup.button.callback('◀ Menú principal', 'main')]
    ];
    return Markup.inlineKeyboard(buttons);
}

function getAllowedHours(lotteryKey) {
    const schedules = {
        florida: {
            name: 'Florida',
            emoji: '🦩',
            slots: [
                { name: '🌅 Mañana', start: 9, end: 13.25 },
                { name: '🌙 Noche',  start: 15, end: 21.25 }
            ]
        },
        georgia: {
            name: 'Georgia',
            emoji: '🍑',
            slots: [
                { name: '🌅 Mañana', start: 9, end: 12.25 },
                { name: '☀️ Tarde',  start: 15, end: 18.75 },
                { name: '🌙 Noche',  start: 20, end: 23.25 }
            ]
        },
        newyork: {
            name: 'Nueva York',
            emoji: '🗽',
            slots: [
                { name: '🌅 Mañana', start: 9, end: 14.25 },
                { name: '🌙 Noche',  start: 15, end: 22.25 }
            ]
        }
    };
    return schedules[lotteryKey];
}

// Hora actual de Cuba en minutos desde medianoche.
function cubaNowMinutes() {
    const now = moment.tz(TIMEZONE);
    return now.hours() * 60 + now.minutes();
}

// Indica si para Georgia ya estamos en la fase del turno Noche (la última
// jugada del día) o pasada ella: la próxima oportunidad es mañana.
function isGeorgiaNightPhase() {
    const schedule = getAllowedHours('georgia');
    const night = schedule?.slots?.find(s => s.name.includes('Noche'));
    if (!night) return false;
    return cubaNowMinutes() >= Math.round(night.start * 60);
}

// Indica si ya cerró la última lotería del día (hoy: Georgia Noche, 11:15 p. m.
// de Cuba). A partir de ahí ninguna lotería admite jugadas hasta mañana, así que
// "elige otra lotería" deja de tener sentido para cualquiera de ellas.
function isAfterLastClose() {
    let lastEnd = null;
    for (const key of ['florida', 'georgia', 'newyork']) {
        const schedule = getAllowedHours(key);
        for (const slot of schedule?.slots || []) {
            if (lastEnd === null || slot.end > lastEnd) lastEnd = slot.end;
        }
    }
    if (lastEnd === null) return false;
    return cubaNowMinutes() >= Math.round(lastEnd * 60);
}

// ¿El aviso debe invitar a volver mañana? Sí en el turno Noche de Georgia (la
// última jugada del día de esa lotería) y, en general, pasada la última hora de
// cierre del día (11:15 p. m. de Cuba): en ese momento ya no queda ninguna
// lotería disponible hasta mañana.
function shouldComeBackTomorrow(lotteryKey) {
    return (lotteryKey === 'georgia' && isGeorgiaNightPhase()) || isAfterLastClose();
}

// Última línea del aviso de horario no disponible. El texto "vuelve mañana" se
// usa para el turno Noche de Georgia y para cualquier lotería pasada la última
// hora de cierre del día; el resto conserva el original. Cubre el cierre
// automático (pasada la hora) y el manual. Mantiene el emoji inicial.
function scheduleUnavailableLastLine(lotteryKey) {
    return shouldComeBackTomorrow(lotteryKey)
        ? '🔄 Por favor, vuelve mañana dentro del horario permitido. ¡Te esperamos!'
        : '🔄 Por favor, intenta dentro del horario o elige otra lotería. ¡Te esperamos!';
}

// Última línea del aviso "no hay una sesión abierta", que aparece cuando la
// sesión del turno está cerrada (p. ej. cierre manual del admin) dentro del
// horario permitido. Para el turno Noche de Georgia —y pasada la última hora de
// cierre— también indica que vuelva mañana; el resto conserva el texto original.
// Mantiene el emoji inicial.
function noOpenSessionLastLine(lotteryKey) {
    return shouldComeBackTomorrow(lotteryKey)
        ? '🔄 Por favor, vuelve mañana dentro del horario permitido. ¡Te esperamos!'
        : '🔄 Por favor, espera a que se abra una sesión o elige otra lotería. ¡Estamos contigo!';
}

// Aviso de "fuera de horario" para una lotería. Se usa tanto en el guardia de
// horario del flujo de apuesta como al detectar una sesión ya cerrada, para que
// el usuario reciba la misma redacción en ambos casos. Devuelve null si la
// lotería no tiene horario configurado.
function buildScheduleUnavailableMessage(lotteryName) {
    const region = regionMap[lotteryName];
    if (!region) return null;
    const schedule = getAllowedHours(region.key);
    if (!schedule) return null;
    let hoursText = '';
    for (const slot of schedule.slots) {
        const startStr = moment().tz(TIMEZONE).hours(Math.floor(slot.start)).minutes((slot.start % 1) * 60).format('h:mm A');
        const endStr = moment().tz(TIMEZONE).hours(Math.floor(slot.end)).minutes((slot.end % 1) * 60).format('h:mm A');
        hoursText += `${slot.name}: ${startStr} - ${endStr}\n`;
    }
    return `⏰ <b>Horario no disponible para ${schedule.emoji} ${schedule.name}</b>\n\n` +
        `📅 Los horarios permitidos (hora de Cuba) son:\n${hoursText}\n` +
        scheduleUnavailableLastLine(region.key);
}

// ========== MIDDLEWARE MEJORADO (AHORA PASA EL CONTEXTO A GETUSER) ==========
bot.use(async (ctx, next) => {
    const uid = ctx.from?.id;
    if (uid) {
        try {
            const firstName = ctx.from.first_name || '';
            const username = ctx.from.username || null;
            // Pasamos ctx para que pueda marcar nuevo usuario en sesión
            const user = await getUser(uid, firstName, username, ctx);
            ctx.dbUser = user || { cup: 0, usd: 0 };

            if (ctx.dbUser?.is_banned) {
                if (ctx.updateType === 'message' && ctx.message?.text) {
                    if (ctx.message.text.startsWith('/')) {
                        await ctx.reply('🚫 Tu cuenta ha sido baneada.');
                        return;
                    }
                    return next();
                }
                if (ctx.updateType === 'callback_query') {
                    await ctx.answerCbQuery('⛔ Bloqueado', { show_alert: true });
                }
                return;
            }

            // Usuario nuevo o re-registrado tras ser eliminado: solo se activa con
            // /start (bienvenida + bono). Si fue eliminado por un admin, cualquier
            // otro comando, botón o mensaje recibe un aviso y NO se procesa hasta
            // que toque /start. Si es un usuario completamente nuevo, se le da la
            // bienvenida con cualquier interacción.
            if (ctx.session?.isNewUser) {
                const isCallback = ctx.updateType === 'callback_query';
                const isUserMessage = ctx.updateType === 'message';
                const msgText = ctx.message?.text || '';
                // Updates de servicio sin texto ni callback (my_chat_member, inline_query,
                // etc.) no deben disparar la redirección ni la bienvenida. Solo se
                // bloquean las interacciones reales del usuario: texto, botones
                // (callback_query) y adjuntos (fotos/stickers/documentos).
                // Esto evita que el desbloqueo del bot (que llega antes de /start)
                // envíe el aviso de "selecciona el botón Inicio".
                if (!msgText && !isCallback && !isUserMessage) return next();
                if (!/^\/start(?:\s|$)/.test(msgText)) {
                    if (ctx.session?.isDeletedUser) {
                        try {
                            await ctx.reply(
                                `👋 ¡Hola de nuevo, ${escapeHTML(firstName)}! ¿En qué podemos ayudarte hoy?\n\n` +
                                `Por favor, selecciona el botón Inicio en el menú lateral si deseas continuar interactuando con nuestro asistente.`,
                                { parse_mode: 'HTML' }
                            );
                        } catch (blockErr) {
                            console.error('Error enviando aviso a usuario re-registrado:', blockErr);
                        }
                        if (isCallback) {
                            await ctx.answerCbQuery().catch(() => {});
                        }
                        return;
                    }
                    // Un usuario nuevo (no eliminado) que pulsa un botón sí opera
                    // con normalidad: solo se le da la bienvenida cuando escribe.
                    if (isCallback) return next();
                    try {
                        await sendNewUserWelcome(ctx);
                    } catch (welcomeErr) {
                        console.error('Error enviando bienvenida a usuario nuevo:', welcomeErr);
                    }
                }
            }
        } catch (e) {
            console.error('Error cargando usuario en middleware:', e);
            ctx.dbUser = { cup: 0, usd: 0 };
        }
    }
    return next();
});

// ========== COMANDOS ==========
// ========== BIENVENIDA PARA USUARIOS NUEVOS / RE-REGISTRADOS ==========
// Envía el mensaje de bienvenida y el bono. Solo se ejecuta con /start; cualquier
// otra interacción queda bloqueada en el middleware hasta que el usuario lo toque.
async function sendNewUserWelcome(ctx) {
    const firstName = ctx.from?.first_name || '';
    const me = await ctx.telegram.getMe().catch(() => ({}));
    const botName = me.first_name || 'el Bot';

    const welcomeText =
        `👋 ¡Hola, ${escapeHTML(firstName)}! Bienvenido a ${escapeHTML(formatBotDisplayName(botName))}, tu asistente de la suerte 🍀\n\n` +
        `Estamos encantados de tenerte aquí. ¿Listo para jugar y ganar? 🎲\n\n` +
        `Usa los botones del menú para explorar todas las opciones. Si tienes dudas, solo escríbenos.`;

    // Bienvenida con foto (Assets/Inicio.webp). Si el archivo no existe o el
    // envío falla, se cae al mensaje de texto para no romper el /start.
    const welcomePhotoPath = 'Assets/Inicio.webp';
    let photoSent = false;
    if (fs.existsSync(welcomePhotoPath)) {
        try {
            await ctx.replyWithPhoto(
                { source: welcomePhotoPath },
                { caption: welcomeText, reply_markup: getMainKeyboard(ctx).reply_markup, protect_content: true }
            );
            photoSent = true;
        } catch (photoErr) {
            console.error('Error enviando foto de bienvenida, usando texto:', photoErr.message);
        }
    }
    if (!photoSent) {
        await ctx.reply(welcomeText, getMainKeyboard(ctx));
    }

    const bonusAmount = parseFloat(ctx.dbUser?.bonus_cup);
    const normalizedBonus = Number.isFinite(bonusAmount) ? bonusAmount : BONUS_CUP_DEFAULT;
    if (normalizedBonus > 0) {
        const bonusDisplay = Number.isInteger(normalizedBonus) ? normalizedBonus.toFixed(0) : normalizedBonus.toFixed(2);
        await ctx.reply(
            `🎁 <b>¡Bono de bienvenida!</b>\n\n` +
            `Has recibido <b>${bonusDisplay} CUP</b> como bono no transferible ni retirable.\n` +
            `Puedes usar este bono para jugar y ganar premios reales. ¡Buena suerte! 🍀`,
            { parse_mode: 'HTML' }
        );
    }

    if (ctx.session) {
        ctx.session.isNewUser = false;
        delete ctx.session.isDeletedUser;
    }
}

bot.command('start', async (ctx) => {
    const uid = ctx.from.id;
    const refParam = ctx.payload;

    // Tocar /start completa el re-registro tras una eliminación por admin: marcar
    // restored_at en deleted_users para desbloquear también la webapp (la API
    // bloquea mientras exista una eliminación vigente, es decir restored_at nulo).
    // El update filtra por restored_at nulo para que SOLO el primer /start tras la
    // eliminación registre el reingreso; toques posteriores de /start no lo reescriben.
    try {
        await supabase
            .from('deleted_users')
            .update({ restored_at: new Date() })
            .eq('telegram_id', uid)
            .is('restored_at', null);
    } catch (e) {
        console.error('Error marcando restored_at en deleted_users durante /start:', e);
    }

    if (refParam && ctx.session?.isNewUser) {
        const refId = parseInt(refParam);
        if (refId && refId !== uid) {
            if (!ctx.dbUser || ctx.dbUser.ref_by === null) {
                await supabase
                    .from('users')
                    .update({ ref_by: refId })
                    .eq('telegram_id', uid);
            }
        }
    }

    if (ctx.session?.isNewUser) {
        await sendNewUserWelcome(ctx);
    } else {
        await safeEdit(ctx,
            `👋 ¡Hola de nuevo, ${escapeHTML(ctx.from.first_name || '')}! ¿En qué podemos ayudarte hoy?\n\n` +
            `Selecciona una opción del menú para continuar.`,
            getMainKeyboard(ctx)
        );
    }
});

bot.command('jugar', async (ctx) => {
    await safeEdit(ctx, '🎲 Por favor, selecciona una lotería para comenzar a jugar:', playLotteryKbd());
});

bot.command('mi_dinero', async (ctx) => {
    const user = ctx.dbUser;
    const rate = await getExchangeRateUSD();
    const cup = parseFloat(user.cup) || 0;
    const usd = parseFloat(user.usd) || 0;
    const bonusCup = parseFloat(user.bonus_cup) || 0;
    const cupToUsd = (cup / rate).toFixed(2);
    const usdToCup = (usd * rate).toFixed(2);

    let text = `💰 <b>Tu saldo actual es:</b>\n\n` +
        `🇨🇺 <b>CUP:</b> ${cup.toFixed(2)} (principal)\n` +
        `💵 <b>USD:</b> ${usd.toFixed(2)} (aprox. ${usdToCup} CUP)\n`;
        if (bonusCup > 0) {
        text += `🎁 <b>Bono (no transferible ni retirable):</b> ${bonusCup.toFixed(2)} CUP\n`;
        }
        text += `\n¿Qué deseas hacer?`;
    await safeEdit(ctx, text, myMoneyKbd());
});

bot.command('mis_jugadas', async (ctx) => {
    const uid = ctx.from.id;
    const { data: bets } = await supabase
        .from('bets')
        .select('*')
        .eq('user_id', uid)
        .order('placed_at', { ascending: false })
        .limit(5);

    if (!bets || bets.length === 0) {
        await safeEdit(ctx,
            '📭 Aún no has realizado ninguna jugada. ¡Anímate a participar! 🎲\n\n' +
            'Para jugar, selecciona "🎲 Jugar" en el menú y sigue las instrucciones.',
            getMainKeyboard(ctx)
        );
    } else {
        const text = await buildLastBetsText(bets);
        await safeEdit(ctx, text, getMainKeyboard(ctx));
    }
});

//---------- Cambios hechos por Luis David ----------//

bot.command('referidos', async (ctx) => {
    try {
        const uid = ctx.from.id;
        const botInfo = await ctx.telegram.getMe();
        const link = `https://t.me/${botInfo.username}?start=${uid}`;

        // Obtener lista de referidos
        const { data: referidos } = await supabase
            .from('users')
            .select('telegram_id, first_name, username')
            .eq('ref_by', uid);

        const totalReferidos = referidos?.length || 0;
        let totalAportadoCUP = 0;
        let referidosList = '';
        const referralRate = await getReferralCommissionRate();

        if (totalReferidos > 0) {
            const { data: comisiones } = await supabase
                .from('bets')
                .select('user_id, commission_amount, commission_currency')
                .eq('referrer_id', uid)
                .gt('commission_amount', 0);

            const aportePorUsuario = new Map();
            for (const ref of referidos) {
                const nombreMostrar = ref.username ? `@${ref.username}` : (ref.first_name || `ID ${ref.telegram_id}`);
                aportePorUsuario.set(ref.telegram_id, { totalCUP: 0, nombre: nombreMostrar });
            }

            if (comisiones && comisiones.length > 0) {
                const tasaUSD = await getExchangeRateUSD();
                for (const com of comisiones) {
                    const userId = com.user_id;
                    const amount = parseFloat(com.commission_amount) || 0;
                    let amountCUP = (com.commission_currency === 'USD') ? amount * tasaUSD : amount;
                    const entry = aportePorUsuario.get(userId);
                    if (entry) entry.totalCUP += amountCUP;
                }
            }

            const listado = Array.from(aportePorUsuario.values())
                .sort((a, b) => b.totalCUP - a.totalCUP)
                .slice(0, 30);

            for (const item of listado) {
                referidosList += `• ${escapeHTML(item.nombre)} 👉 ${item.totalCUP.toFixed(2)} CUP\n`;
                totalAportadoCUP += item.totalCUP;
            }
        }

        let mensaje = `💸 <b>¡GANA DINERO EXTRA INVITANDO AMIGOS! 💰</b>\n\n` +
            `🎯 <b>¿Cómo funciona?</b>\n` +
            `1️⃣ Comparte tu enlace personal con amigos\n` +
            `2️⃣ Cuando se registren y jueguen, tú ganas una comisión\n` +
            `3️⃣ Recibirás un ${formatReferralPercent(referralRate)}% del monto de CADA apuesta que realicen\n` +
            `4️⃣ ¡Es automático y para siempre! 🔄\n\n` +
            `🔥 Sin límites, sin topes, sin esfuerzo.\n\n` +
            `📲 <b>Tu enlace mágico:</b> 👇\n` +
            `<code>${escapeHTML(link)}</code>\n\n` +
            `📊 <b>Tus estadísticas:</b>\n` +
            `👥 Referidos registrados: ${totalReferidos}\n`;

        if (totalReferidos > 0) {
            mensaje += `💰 <b>Total aportado por tus referidos:</b> ${totalAportadoCUP.toFixed(2)} CUP\n\n`;
            mensaje += `📋 <b>Lista de referidos y su aporte:</b>\n${referidosList}`;
        } else {
            mensaje += `\nAún no tienes referidos. ¡Comparte tu enlace y empieza a ganar!`;
        }

        await safeEdit(ctx, mensaje, getMainKeyboard(ctx));
    } catch (error) {
        console.error('Error en comando referidos:', error);
        await ctx.reply('❌ Ocurrió un error inesperado. Por favor, intenta más tarde.');
    }
});

bot.command('ayuda', async (ctx) => {
    await safeEdit(ctx,
        '📩 <b>¿Tienes dudas o necesitas ayuda?</b>\n\n' +
        'Puedes escribir directamente en este chat. Tu mensaje será recibido por nuestro equipo de soporte y te responderemos a la mayor brevedad.\n\n',
        Markup.inlineKeyboard([[Markup.button.callback('◀ Volver al inicio', 'main')]])
    );
});

bot.command('web_app', async (ctx) => {
    const webAppButton = Markup.inlineKeyboard([
        Markup.button.webApp('🚀 Abrir Web-App', `${WEBAPP_URL}/app.html`)
    ]);
    await ctx.reply('Haz clic en el botón para acceder a nuestra plataforma web interactiva:', webAppButton);
});

bot.command('cancel', async (ctx) => {
    const cleared = clearPendingFlow(ctx.session || {});
    if (cleared) {
        await ctx.reply('✅ Operación cancelada. Ya puedes realizar otra acción.', getMainKeyboard(ctx));
    } else {
        await ctx.reply('ℹ️ No hay ninguna operación en curso para cancelar.', getMainKeyboard(ctx));
    }
});

// ========== ACCIONES ==========
bot.action('main', async (ctx) => {
    const firstName = ctx.from.first_name || '';
    await safeEdit(ctx,
        `👋 ¡Hola de nuevo, ${escapeHTML(firstName)}! ¿En qué podemos ayudarte hoy?\n\n` +
        `Selecciona una opción del menú para continuar.`,
        getMainKeyboard(ctx)
    );
});

bot.action('play', async (ctx) => {
    // Eliminar el GIF de la lotería seleccionada anteriormente (no se acumulan)
    try {
        const gifId = ctx.session?.lotteryGifMessageId;
        if (gifId) await ctx.telegram.deleteMessage(ctx.chat.id, gifId);
    } catch (e) { /* ya borrado o demasiado antiguo */ }
    ctx.session.lotteryGifMessageId = null;
    await safeEdit(ctx, '🎲 Elige una lotería para comenzar:', playLotteryKbd());
});

bot.action(/lot_(.+)/, async (ctx) => {
    try {
        const lotteryKey = ctx.match[1];
        const lotteryName = lotteryKey === 'florida' ? 'Florida' : lotteryKey === 'georgia' ? 'Georgia' : 'Nueva York';
        const region = regionMap[lotteryName];
        const schedule = getAllowedHours(lotteryKey);

        const now = moment.tz(TIMEZONE);
        const currentMinutes = now.hours() * 60 + now.minutes();
        const isAllowed = schedule.slots.some(slot => {
            const startMinutes = slot.start * 60;
            const endMinutes = slot.end * 60;
            return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
        });

        if (!isAllowed) {
            let hoursText = '';
            for (const slot of schedule.slots) {
                const startStr = moment().tz(TIMEZONE).hours(Math.floor(slot.start)).minutes((slot.start % 1) * 60).format('h:mm A');
                const endStr = moment().tz(TIMEZONE).hours(Math.floor(slot.end)).minutes((slot.end % 1) * 60).format('h:mm A');
                hoursText += `${slot.name}: ${startStr} - ${endStr}\n`;
            }

            const errorMsg = 
                `⏰ <b>Horario no disponible para ${schedule.emoji} ${schedule.name}</b>\n\n` +
                `📅 Los horarios permitidos (hora de Cuba) son:\n${hoursText}\n` +
                scheduleUnavailableLastLine(lotteryKey);

            await safeEdit(ctx, errorMsg, playLotteryKbd());
            return;
        }

        const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
        const { data: activeSession, error } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('lottery', lotteryName)
            .eq('date', today)
            .eq('status', 'open')
            .maybeSingle();

        if (error) {
            console.error('Error al consultar sesión:', error);
            await ctx.reply('❌ Lo sentimos, ocurrió un error al verificar la sesión. Por favor, intenta más tarde.', getMainKeyboard(ctx));
            return;
        }

        if (!activeSession) {
            let hoursText = '';
            for (const slot of schedule.slots) {
                const startStr = moment().tz(TIMEZONE).hours(Math.floor(slot.start)).minutes((slot.start % 1) * 60).format('h:mm A');
                const endStr = moment().tz(TIMEZONE).hours(Math.floor(slot.end)).minutes((slot.end % 1) * 60).format('h:mm A');
                hoursText += `${slot.name}: ${startStr} - ${endStr}\n`;
            }
            const errorMsg = 
                `❌ <b>No hay una sesión abierta en este momento para ${schedule.emoji} ${schedule.name}</b>\n\n` +
                `📅 Horarios de juego (hora de Cuba):\n${hoursText}\n` +
                noOpenSessionLastLine(lotteryKey);
            await safeEdit(ctx, errorMsg, playLotteryKbd());
            return;
        }

        ctx.session.lottery = lotteryName;
        ctx.session.sessionId = activeSession.id;

        await ctx.answerCbQuery().catch(() => {});
        try { await ctx.deleteMessage(); } catch (e) {}

        const videoPath = lotteryVideoMap[lotteryKey];
        if (videoPath) {
            try {
                const animMsg = await ctx.replyWithAnimation({ source: videoPath }, { protect_content: true });
                // Guardar para poder eliminarlo si el usuario vuelve atrás
                ctx.session.lotteryGifMessageId = animMsg.message_id;
            } catch (e) {
                console.warn('Error enviando video de lotería:', e.message);
            }
        }

        await ctx.reply(
            `✅ Has seleccionado <b>${escapeHTML(lotteryName)}</b> - Turno <b>${escapeHTML(activeSession.time_slot)}</b>.\n` +
            `Ahora elige el tipo de jugada que deseas realizar:`,
            { parse_mode: 'HTML', reply_markup: playTypeKbd().reply_markup }
        );
    } catch (e) {
        console.error('Error en lot_ handler:', e);
        await ctx.reply('❌ Ups, ocurrió un error inesperado. Por favor, intenta de nuevo.', getMainKeyboard(ctx));
    }
});

bot.action(/type_(.+)/, async (ctx) => {
    const betType = ctx.match[1];
    ctx.session.betType = betType;
    ctx.session.awaitingBet = true;
    const lottery = ctx.session.lottery || 'Florida';

    const { data: price } = await supabase
        .from('play_prices')
        .select('payout_multiplier, min_cup, min_usd, max_cup, max_usd')
        .eq('bet_type', betType)
        .single();

    let priceInfo = '';
    if (price) {
        priceInfo = `🎁 <b>Pago de Jugada:</b> x${price.payout_multiplier}\n` +
                    `📉 <b>Mín:</b> ${price.min_cup} CUP / ${price.min_usd} USD  ` +
                    `📈 <b>Máx:</b> ${price.max_cup || '∞'} CUP / ${price.max_usd || '∞'} USD\n\n`;
    }

    let instructions = '';
    switch (betType) {
        case 'fijo':
            instructions = `🎯 <b>FIJO</b> - ${regionMap[lottery]?.emoji || '🎰'} ${escapeHTML(lottery)}\n\n` +
                priceInfo +
                `Escribe una línea por cada jugada. Puedes poner varios números de 2 DÍGITOS separados por espacios o comas en la misma línea.\n` +
                `<b>Formato:</b> <code>12 con 5 CUP</code> o <code>79 10 34*20 CUP</code>\n` +
                `También puedes usar <b>D</b> (decena) o <b>T</b> (terminal):\n` +
                `- <code>D2 con 5 CUP</code> significa 20, 21, ..., 29 con 5 CUP cada uno.\n` +
                `- <code>T5 con 5 CUP</code> significa 05, 15, ..., 95 con 5 CUP cada uno.\n\n` +
                `Ejemplos:\n12 con 5 CUP\n34*2 USD\n79 10 34 con 50 CUP\nD2 con 5 CUP\nT5*1 USD\n\n` +
                `💭 <b>Escribe tus jugadas (una o varias líneas):</b>`;
            break;
        case 'corridos':
            instructions = `🏃 <b>CORRIDOS</b> - ${regionMap[lottery]?.emoji || '🎰'} ${escapeHTML(lottery)}\n\n` +
                priceInfo +
                `Escribe una línea por cada número de 2 DÍGITOS, o varios separados.\n` +
                `<b>Formato:</b> <code>17 con 5 CUP</code> o <code>32 33*10 CUP</code>\n\n` +
                `Ejemplos:\n17 con 5 CUP\n32 33*10 CUP\n62 con 1 USD\n\nD5 con 1 USD\nT9*20 CUP\n\n` +
                `💭 <b>Escribe tus jugadas:</b>`;
            break;
        case 'centena':
            instructions = `💯 <b>CENTENA</b> - ${regionMap[lottery]?.emoji || '🎰'} ${escapeHTML(lottery)}\n\n` +
                priceInfo +
                `Escribe una línea por cada número de 3 DÍGITOS, o varios separados.\n` +
                `<b>Formato:</b> <code>517 con 8 CUP</code> o <code>419 123*10 CUP</code>\n\n` +
                `Ejemplos:\n517 con 8 CUP\n419 123*10 CUP\n234 con 0.5 USD\n\n` +
                `💭 <b>Escribe tus jugadas:</b>`;
            break;
        case 'parle':
            instructions = `🔗 <b>PARLET</b> - ${regionMap[lottery]?.emoji || '🎰'} ${escapeHTML(lottery)}\n\n` +
                priceInfo +
                `Escribe una línea por cada combinación de dos números de 2 DÍGITOS, separados por "x"; o varias combinaciones separadas.\n` +
                `<b>Formato:</b> <code>17x32 con 5 CUP</code> o <code>21x93 54x95*2 CUP</code>\n\n` +
                `Ejemplos:\n17x32 con 5 CUP\n21x93 54x95 con 2 CUP\n32x62*0.5 USD\n\n` +
                `💭 <b>Escribe tus parlets:</b>`;
            break;
    }
    await safeEdit(ctx, instructions, null);
});

// --- Confirmación de recorte al máximo permitido (números repetidos) ---
bot.action('bet_override_accept', async (ctx) => {
    try {
        await ctx.answerCbQuery().catch(() => {});
        const uid = ctx.from.id;
        const overrideCheck = ctx.session?.pendingBetOverride;
        const modalLottery = overrideCheck?.lottery || '';
        const modalBetType = overrideCheck?.betType || '';
        const modalKey = getModalKey(modalLottery, modalBetType, uid);
        if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey);
        // Verificar intersección con resuelto desde web (ignorando entradas stale > 5 min)
        try {
            if (overrideCheck) {
                const c = canonizeItems(overrideCheck.items, overrideCheck.betType);
                const rw = global.resolvedWebCanon?.get(Number(uid));
                const isStale = rw && (Date.now() - (rw.at || 0)) > 5 * 60 * 1000;
                if (rw?.canonSet && !isStale && setsIntersect(c, rw.canonSet)
                    && rw.lottery === overrideCheck.lottery && rw.betType === overrideCheck.betType) {
                    try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {}
                    try { delete ctx.session.pendingBetOverride; } catch (e) {}
                    try { delete ctx.session.awaitingBet; } catch (e) {}
                    try { delete ctx.session.betType; } catch (e) {}
                    try { delete ctx.session.lottery; } catch (e) {}
                    try { delete ctx.session.sessionId; } catch (e) {}
                    try { await ctx.deleteMessage(); } catch (e) {}
                    const modalKey = getModalKey(overrideCheck.lottery, overrideCheck.betType, uid);
                    try { if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey); } catch (e) {}
                    const msg = buildCrossResolvedMessage(overrideCheck.items, overrideCheck.betType, overrideCheck.exceedData, rw.canonSet);
                    await ctx.reply(msg, getMainKeyboard(ctx)).catch(() => {});
                    return;
                }
                // Limpiar entrada stale si existe
                if (isStale) { try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {} }
                // Marcar como resuelto desde bot
                try {
                    if (global.resolvedBotCanon) global.resolvedBotCanon.set(Number(uid), { canonSet: c, betType: overrideCheck.betType, sessionId: overrideCheck.sessionId, lottery: overrideCheck.lottery, at: Date.now() });
                } catch (e) {}
            }
        } catch (e) {}
        const override = ctx.session?.pendingBetOverride;
        if (!override) {
            await safeEdit(ctx, '⏳ Esta confirmación ya no está disponible. Por favor, envía tu jugada de nuevo.', null);
            return;
        }
        const { betType, rawText, items, sessionId, lottery, exceedData } = override;
        if (!sessionId) {
            await safeEdit(ctx, '❌ No se encontró la sesión de juego activa. Por favor inicia de nuevo con 🎲 Jugar.', getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingBetOverride;
            return;
        }

        const clamped = clampItemsToMax(items, betType, exceedData);
        if (clamped.totalCUP <= 0 && clamped.totalUSD <= 0) {
            await safeEdit(ctx, '❌ Después del recorte no queda monto válido en la jugada. La apuesta fue cancelada.', getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingBetOverride;
            return;
        }

        // Re-validar límites contra BD actual (evita sobreapuesta si web
        // registró directo mientras el modal del bot estaba abierto)
        const limitCheckBot = await checkExistingBetLimits({
            items: clamped.items,
            betType,
            sessionId,
            userId: uid,
            maxCup: exceedData?.maxCup,
            maxUsd: exceedData?.maxUsd
        });
        if (!limitCheckBot.ok) {
            // Re-validar con datos frescos de BD para obtener el monto admisible actualizado
            const freshCheck = await validateBetLimits(items, betType, {
                max_cup: exceedData?.maxCup,
                max_usd: exceedData?.maxUsd
            }, { userId: uid, sessionId, excludeBetId: null });
            if (freshCheck.ok) {
                // Ya no excede con los datos frescos → registrar directamente
                const user = ctx.dbUser || { cup: 0, usd: 0, bonus_cup: 0 };
                ctx.session.pendingBetOverride = null;
                await placeBetAndConfirm(ctx, {
                    uid,
                    user,
                    betType,
                    playSessionId: sessionId,
                    rawText,
                    items: clamped.items,
                    totalCUP: clamped.totalCUP,
                    totalUSD: clamped.totalUSD,
                    session: ctx.session,
                    clamped: true,
                    exceededNums: exceededNumsInItems(items, betType, exceedData)
                });
                try { await ctx.deleteMessage(); } catch (e) {}
                return;
            } else if (freshCheck.confirmable) {
                // Aún excede pero HAY cupo admisible → actualizar modal con monto actualizado
                const freshClamped = clampItemsToMax(items, betType, freshCheck.exceedData);
                if (freshClamped.totalCUP <= 0 && freshClamped.totalUSD <= 0) {
                    const ed = freshCheck.exceedData || {};
                    const nums = [...new Set([...(ed.cupExceeders || []), ...(ed.usdExceeders || []), ...(freshCheck.exceeders || [])].map(String))];
                    const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
                    const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
                    const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
                    const isPlural = nums.length > 1;
                    const subject = isPlural
                        ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                        : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0] || ''}`;
                    const verb = isPlural ? 'están' : 'está';
                    const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
                    // Preferir el aviso con monto/moneda reales ("ya fue apostado a su
                    // máximo permitido de 2.00 USD"); el genérico queda de fallback.
                    const maxedMsg = maxedBlockFromExceedData(betType, freshCheck.exceedData);
                    await safeEdit(ctx, maxedMsg || genericMsg, getMainKeyboard(ctx));
                    if (ctx.session) delete ctx.session.pendingBetOverride;
                    try { await ctx.deleteMessage(); } catch (e) {}
                    return;
                }
                const lotteryVal = lottery || ctx.session?.lottery || null;
                ctx.session.pendingBetOverride = {
                    betType,
                    rawText,
                    items: freshClamped.items,
                    sessionId,
                    lottery: lotteryVal,
                    exceedData: freshCheck.exceedData,
                    error: freshCheck.error,
                    canon: Array.from(canonizeItems(freshClamped.items, betType))
                };
                const admissibleLines = admissibleLinesForNumbers(freshClamped.items, betType, freshCheck.exceedData);
                const isSingleOne = admissibleLines.length === 1
                    && /:\s*1\.00 (CUP|USD)\.$/.test(admissibleLines[0]);
                const question = isSingleOne ? '¿Deseas apostárselo?' : '¿Deseas apostárselos?';
                const admissibleLine = admissibleLines.length > 0 ? `\n\n${admissibleLines.join('\n')}` : '';
                const omitLabel = betType === 'centena' ? '❌ No, omitirla(s)' : '❌ No, omitirlo(s)';
                await safeEdit(ctx, `${freshCheck.error}${admissibleLine}\n${question}`, {
                    reply_markup: Markup.inlineKeyboard([
                        [Markup.button.callback(omitLabel, 'bet_override_reject'),
                         Markup.button.callback('✅ Sí, apostar', 'bet_override_accept')]
                    ]).reply_markup
                });
                try {
                    if (bot.pendingLimitModals) {
                        const modalKey = getModalKey(lotteryVal, betType, uid);
                        bot.pendingLimitModals.set(modalKey, {
                            chatId: ctx.chat.id,
                            messageId: ctx.callbackQuery.message.message_id,
                            type: 'bet_override',
                            fromId: ctx.from.id,
                            at: Date.now(),
                            canon: Array.from(canonizeItems(freshClamped.items, betType)),
                            betType,
                            sessionId,
                            lottery: lotteryVal
                        });
                    }
                } catch (e) {}
                return;
            }
            // No hay cupo admisible (todos al máximo) → error final
            const ed = freshCheck.exceedData || {};
            const nums = [...new Set([...(ed.cupExceeders || []), ...(ed.usdExceeders || []), ...(freshCheck.exceeders || [])].map(String))];
            const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
            const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
            const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
            const isPlural = nums.length > 1;
            const subject = isPlural
                ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0] || ''}`;
            const verb = isPlural ? 'están' : 'está';
            const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
            // El número ya fue apostado a su tope (p. ej. la web apostó el máximo
            // exacto mientras el modal estaba abierto): avisar con el monto y la
            // moneda reales, no con el genérico sin importe.
            const maxedMsg = maxedBlockFromExceedData(betType, freshCheck.exceedData);
            await safeEdit(ctx, maxedMsg || genericMsg, getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingBetOverride;
            try { await ctx.deleteMessage(); } catch (e) {}
            return;
        }

        const user = ctx.dbUser || { cup: 0, usd: 0, bonus_cup: 0 };
        ctx.session.pendingBetOverride = null;

        await placeBetAndConfirm(ctx, {
            uid,
            user,
            betType,
            playSessionId: sessionId,
            rawText,
            items: clamped.items,
            totalCUP: clamped.totalCUP,
            totalUSD: clamped.totalUSD,
            session: ctx.session,
            clamped: true,
            exceededNums: exceededNumsInItems(items, betType, exceedData)
        });
        // Eliminar el mensaje de confirmación de recorte (la jugada ya se confirmó
        // arriba; si falló, placeBetAndConfirm ya notificó el error al usuario).
        try { await ctx.deleteMessage(); } catch (e) {}
    } catch (e) {
        console.error('Error en bet_override_accept:', e);
        await ctx.reply('❌ Ocurrió un error al procesar la apuesta. Intenta de nuevo.', getMainKeyboard(ctx)).catch(() => {});
    }
});

bot.action('bet_override_reject', async (ctx) => {
    try {
        await ctx.answerCbQuery().catch(() => {});
        const uid = ctx.from.id;
        const overrideCheck = ctx.session?.pendingBetOverride;
        const modalLottery = overrideCheck?.lottery || '';
        const modalBetType = overrideCheck?.betType || '';
        const modalKey = getModalKey(modalLottery, modalBetType, uid);
        if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey);
        // Verificar intersección con resuelto desde web (ignorando entradas stale > 5 min)
        try {
            if (overrideCheck) {
                const c = canonizeItems(overrideCheck.items, overrideCheck.betType);
                const rw = global.resolvedWebCanon?.get(Number(uid));
                const isStale = rw && (Date.now() - (rw.at || 0)) > 5 * 60 * 1000;
                if (rw?.canonSet && !isStale && setsIntersect(c, rw.canonSet)
                    && rw.lottery === overrideCheck.lottery && rw.betType === overrideCheck.betType) {
                    try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {}
                    try { delete ctx.session.pendingBetOverride; } catch (e) {}
                    try { delete ctx.session.awaitingBet; } catch (e) {}
                    try { delete ctx.session.betType; } catch (e) {}
                    try { delete ctx.session.lottery; } catch (e) {}
                    try { delete ctx.session.sessionId; } catch (e) {}
                    try { await ctx.deleteMessage(); } catch (e) {}
                    const modalKey = getModalKey(overrideCheck.lottery, overrideCheck.betType, uid);
                    try { if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey); } catch (e) {}
                    const msg = buildCrossResolvedMessage(overrideCheck.items, overrideCheck.betType, overrideCheck.exceedData, rw.canonSet);
                    await ctx.reply(msg, getMainKeyboard(ctx)).catch(() => {});
                    return;
                }
                // Limpiar entrada stale si existe
                if (isStale) { try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {} }
                try {
                    if (global.resolvedBotCanon) global.resolvedBotCanon.set(Number(uid), { canonSet: c, betType: overrideCheck.betType, sessionId: overrideCheck.sessionId, lottery: overrideCheck.lottery, at: Date.now() });
                } catch (e) {}
            }
        } catch (e) {}
        const override = ctx.session?.pendingBetOverride;
        if (!override) {
            await safeEdit(ctx, '⏳ Esta confirmación ya no está disponible. Por favor, envía tu jugada de nuevo.', null);
            return;
        }

        const { betType, rawText, items, sessionId, exceedData } = override;
        const user = ctx.dbUser || { cup: 0, usd: 0, bonus_cup: 0 };

        if (!sessionId) {
            await safeEdit(ctx, '❌ No se encontró la sesión de juego activa. Por favor inicia de nuevo con 🎲 Jugar.', getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingBetOverride;
            return;
        }

        const omitted = omitExceededNumbers(items, betType, exceedData);
        if (omitted.totalCUP <= 0 && omitted.totalUSD <= 0) {
            // Toda la jugada excedía el máximo → se cancela sin botones
            if (ctx.session) {
                delete ctx.session.pendingBetOverride;
                delete ctx.session.awaitingBet;
                delete ctx.session.betType;
                delete ctx.session.sessionId;
            }
            const isCentena = betType === 'centena';
            // Si quedó fuera un solo número, el aviso va en singular; con varios
            // (o ninguno, que no debería pasar aquí) se mantiene el plural.
            const one = omitted.omittedItems.length === 1;
            const article = isCentena ? (one ? 'la' : 'todas las') : (one ? 'el' : 'todos los');
            const typeWord = (betType === 'fijo' || betType === 'corridos') ? (one ? 'número' : 'números')
                : isCentena ? (one ? 'centena' : 'centenas')
                    : betType === 'parle' ? (one ? 'parlet' : 'parlets') : betType;
            const adjective = isCentena ? (one ? 'apostada' : 'apostadas') : (one ? 'apostado' : 'apostados');
            const cancelledMsg = `❌ Has omitido ${article} ${typeWord} ${adjective}. Por lo cual la jugada queda cancelada.`;
            try {
                await ctx.editMessageText(cancelledMsg, { parse_mode: 'HTML', reply_markup: undefined });
            } catch (e) {
                await ctx.reply(cancelledMsg, getMainKeyboard(ctx)).catch(() => {});
            }
            return;
        }

        if (ctx.session) ctx.session.pendingBetOverride = null;

        await placeBetAndConfirm(ctx, {
            uid,
            user,
            betType,
            playSessionId: sessionId,
            rawText,
            items: omitted.items,
            totalCUP: omitted.totalCUP,
            totalUSD: omitted.totalUSD,
            session: ctx.session,
            omitted: true,
            exceededNums: exceededNumsInItems(items, betType, exceedData)
        });
        // Eliminar el mensaje de confirmación del recorte (la jugada ya se confirmó
        // arriba; si falló, placeBetAndConfirm ya notificó el error al usuario).
        try { await ctx.deleteMessage(); } catch (e) {}
    } catch (e) {
        console.error('Error en bet_override_reject:', e);
        await ctx.reply('❌ La apuesta fue cancelada.', getMainKeyboard(ctx)).catch(() => {});
    }
});

// --- Confirmación de apuesta nueva con números ya al máximo (MAXED_NUMBERS_ON_BET) ---
// Espejo de la web: al continuar se descartan los números que ya estaban en su
// tope y se aplica el resto de la jugada; al abortar no se registra nada.
bot.action('bet_maxed_accept', async (ctx) => {
    try {
        await ctx.answerCbQuery().catch(() => {});
        const uid = ctx.from.id;
        const pendingCheck = ctx.session?.pendingMaxedOverride;
        const modalLottery = pendingCheck?.lottery || '';
        const modalBetType = pendingCheck?.betType || '';
        const modalKey = getModalKey(modalLottery, modalBetType, uid);
        if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey);
        // Verificar intersección con resuelto desde web (ignorando entradas stale > 5 min)
        try {
            if (pendingCheck) {
                const c = canonizeItems(pendingCheck.items, pendingCheck.betType);
                const rw = global.resolvedWebCanon?.get(Number(uid));
                const isStale = rw && (Date.now() - (rw.at || 0)) > 5 * 60 * 1000;
                if (rw?.canonSet && !isStale && setsIntersect(c, rw.canonSet)
                    && rw.lottery === pendingCheck.lottery && rw.betType === pendingCheck.betType) {
                    try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {}
                    try { if (ctx.session) delete ctx.session.pendingMaxedOverride; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.awaitingBet; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.betType; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.lottery; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.sessionId; } catch (e) {}
                    try { await ctx.deleteMessage(); } catch (e) {}
                    const modalKey = getModalKey(pendingCheck.lottery, pendingCheck.betType, uid);
                    try { if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey); } catch (e) {}
                    const msg = buildCrossResolvedMessage(pendingCheck.items, pendingCheck.betType, pendingCheck.exceedData, rw.canonSet);
                    await ctx.reply(msg, getMainKeyboard(ctx)).catch(() => {});
                    return;
                }
                // Limpiar entrada stale si existe
                if (isStale) { try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {} }
                try {
                    if (global.resolvedBotCanon) global.resolvedBotCanon.set(Number(uid), { canonSet: c, betType: pendingCheck.betType, sessionId: pendingCheck.sessionId, lottery: pendingCheck.lottery, at: Date.now() });
                } catch (e) {}
            }
        } catch (e) {}
        const pending = ctx.session?.pendingMaxedOverride;
        if (!pending) {
            await safeEdit(ctx, '⏳ Esta confirmación ya no está disponible. Por favor, envía tu jugada de nuevo.', null);
            return;
        }
        const { betType, rawText, items, sessionId, exceedData } = pending;
        if (!sessionId) {
            await safeEdit(ctx, '❌ No se encontró la sesión de juego activa. Por favor inicia de nuevo con 🎲 Jugar.', getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingMaxedOverride;
            return;
        }

        const clamped = clampItemsToMax(items, betType, exceedData);
        if (clamped.totalCUP <= 0 && clamped.totalUSD <= 0) {
            await safeEdit(ctx, '❌ Después del recorte no queda monto válido en la jugada. La apuesta fue cancelada.', getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingMaxedOverride;
            return;
        }

        // Re-validar límites contra BD actual (evita sobreapuesta si web
        // registró directo mientras el modal del bot estaba abierto)
        const limitCheckBot = await checkExistingBetLimits({
            items: clamped.items,
            betType,
            sessionId,
            userId: uid,
            maxCup: exceedData?.maxCup,
            maxUsd: exceedData?.maxUsd
        });
        if (!limitCheckBot.ok) {
            const nums = limitCheckBot.exceeders || [];
            const typeNoun = (betType === 'fijo' || betType === 'corridos') ? 'número' : (typeof formatBetTypeLabel === 'function' ? formatBetTypeLabel(betType).toLowerCase() : betType);
            const noun = typeNoun === 'centena' ? 'centena' : typeNoun === 'parle' ? 'parlet' : 'número';
            const nounPlural = noun === 'número' ? 'números' : noun === 'centena' ? 'centenas' : 'parlets';
            const isPlural = nums.length > 1;
            const subject = isPlural
                ? `${noun === 'centena' ? 'Las' : 'Los'} ${nounPlural} ${nums.join(', ')}`
                : `${noun === 'centena' ? 'La' : 'El'} ${noun} ${nums[0]}`;
            const verb = isPlural ? 'están' : 'está';
            const genericMsg = `❌ ${subject} ya ${verb} al monto máximo permitido. Tu jugada no se registró.`;
            // Re-validar con datos frescos para saber si los números quedaron
            // realmente en su tope (p. ej. la web consumió el cupo restante) y
            // avisar con el monto/moneda reales; si aún hubiera cupo, se mantiene
            // el genérico (no se registra para no sobrepasar el máximo).
            let maxedMsg = null;
            try {
                const freshCheck = await validateBetLimits(clamped.items, betType, {
                    max_cup: exceedData?.maxCup,
                    max_usd: exceedData?.maxUsd
                }, { userId: uid, sessionId, excludeBetId: null });
                if (!freshCheck.ok) maxedMsg = maxedBlockFromExceedData(betType, freshCheck.exceedData);
            } catch (e) {}
            await safeEdit(ctx, maxedMsg || genericMsg, getMainKeyboard(ctx));
            if (ctx.session) delete ctx.session.pendingMaxedOverride;
            try { await ctx.deleteMessage(); } catch (e) {}
            return;
        }

        const numOf = (it) => betType === 'parle' ? (normalizeParleValue(it.numero) || it.numero) : it.numero;
        const beforeNums = [...new Set(items.map(it => String(numOf(it))))];
        const afterNums = new Set(clamped.items.map(it => String(numOf(it))));
        const droppedMaxed = beforeNums.filter(n => !afterNums.has(n));

        const user = ctx.dbUser || { cup: 0, usd: 0, bonus_cup: 0 };
        if (ctx.session) ctx.session.pendingMaxedOverride = null;

        await placeBetAndConfirm(ctx, {
            uid,
            user,
            betType,
            playSessionId: sessionId,
            rawText,
            items: clamped.items,
            totalCUP: clamped.totalCUP,
            totalUSD: clamped.totalUSD,
            session: ctx.session,
            clamped: true,
            droppedMaxed,
            exceededNums: exceededNumsInItems(items, betType, exceedData)
        });
        // Eliminar el mensaje del aviso (la jugada ya se confirmó arriba).
        try { await ctx.deleteMessage(); } catch (e) {}
    } catch (e) {
        console.error('Error en bet_maxed_accept:', e);
        await ctx.reply('❌ Ocurrió un error al procesar la apuesta. Intenta de nuevo.', getMainKeyboard(ctx)).catch(() => {});
    }
});

bot.action('bet_maxed_abort', async (ctx) => {
    try {
        await ctx.answerCbQuery().catch(() => {});
        const uid = ctx.from.id;
        const pendingCheck = ctx.session?.pendingMaxedOverride;
        const modalLottery = pendingCheck?.lottery || '';
        const modalBetType = pendingCheck?.betType || '';
        const modalKey = getModalKey(modalLottery, modalBetType, uid);
        if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey);
        // Verificar intersección con resuelto desde web (ignorando entradas stale > 5 min)
        try {
            if (pendingCheck) {
                const c = canonizeItems(pendingCheck.items, pendingCheck.betType);
                const rw = global.resolvedWebCanon?.get(Number(uid));
                const isStale = rw && (Date.now() - (rw.at || 0)) > 5 * 60 * 1000;
                if (rw?.canonSet && !isStale && setsIntersect(c, rw.canonSet)
                    && rw.lottery === pendingCheck.lottery && rw.betType === pendingCheck.betType) {
                    try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {}
                    try { if (ctx.session) delete ctx.session.pendingMaxedOverride; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.awaitingBet; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.betType; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.lottery; } catch (e) {}
                    try { if (ctx.session) delete ctx.session.sessionId; } catch (e) {}
                    try { await ctx.deleteMessage(); } catch (e) {}
                    const modalKey = getModalKey(pendingCheck.lottery, pendingCheck.betType, uid);
                    try { if (bot.pendingLimitModals) bot.pendingLimitModals.delete(modalKey); } catch (e) {}
                    const msg = buildCrossResolvedMessage(pendingCheck.items, pendingCheck.betType, pendingCheck.exceedData, rw.canonSet);
                    await ctx.reply(msg, getMainKeyboard(ctx)).catch(() => {});
                    return;
                }
                // Limpiar entrada stale si existe (ya limpiado en check de conflicto si era stale)
                if (isStale) { try { global.resolvedWebCanon?.delete(Number(uid)); } catch (e) {} }
                // Para entradas fresh de otra lotería/tipo, no borrar (no es conflicto cruzado)
                try {
                    if (global.resolvedBotCanon) global.resolvedBotCanon.set(Number(uid), { canonSet: c, betType: pendingCheck.betType, sessionId: pendingCheck.sessionId, lottery: pendingCheck.lottery, at: Date.now() });
                } catch (e) {}
            }
        } catch (e) {}
        if (ctx.session) ctx.session.pendingMaxedOverride = null;
        try { await ctx.deleteMessage(); } catch (e) {}
        await ctx.reply('❌ Tu apuesta no se registró.', getMainKeyboard(ctx)).catch(() => {});
    } catch (e) {
        console.error('Error en bet_maxed_abort:', e);
        await ctx.reply('❌ Tu apuesta no se registró.', getMainKeyboard(ctx)).catch(() => {});
    }
});

bot.action('my_money', async (ctx) => {
    const user = ctx.dbUser;
    const rate = await getExchangeRateUSD();
    const cup = parseFloat(user.cup) || 0;
    const usd = parseFloat(user.usd) || 0;
    const bonusCup = parseFloat(user.bonus_cup) || 0;
    const cupToUsd = (cup / rate).toFixed(2);
    const usdToCup = (usd * rate).toFixed(2);

    let text = `💰 <b>Tu saldo actual es:</b>\n\n` +
        `🇨🇺 <b>CUP:</b> ${cup.toFixed(2)} (principal)\n` +
        `💵 <b>USD:</b> ${usd.toFixed(2)} (aprox. ${usdToCup} CUP)\n`;
        if (bonusCup > 0) {
        text += `🎁 <b>Bono (no transferible ni retirable):</b> ${bonusCup.toFixed(2)} CUP\n`;
        }
        text += `\n¿Qué deseas hacer?`;
    await safeEdit(ctx, text, myMoneyKbd());
});

bot.action('recharge', async (ctx) => {
    const { data: methods } = await supabase
        .from('deposit_methods')
        .select('*')
        .order('name', { ascending: true });

    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('❌ Por el momento no hay métodos de depósito disponibles. Intenta más tarde.', { show_alert: true });
        return;
    }

    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `dep_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Volver', 'my_money')]);

    await safeEdit(ctx,
        `💵 Recargar saldo\n\nPor favor, elige un método de pago\n\nSelecciona el método:`,
        Markup.inlineKeyboard(buttons)
    );
    try { await ctx.answerCbQuery(); } catch (e) {}
});

bot.action(/^dep_(\d+)$/, async (ctx) => {
    const methodId = parseInt(ctx.match[1]);
    const { data: method } = await supabase
        .from('deposit_methods')
        .select('*')
        .eq('id', methodId)
        .single();

    if (!method) {
        await ctx.answerCbQuery('Método no encontrado. Por favor, selecciona otro.', { show_alert: true });
        return;
    }

    try { await ctx.answerCbQuery(); } catch (e) {}

    ctx.session.depositMethod = method;
    ctx.session.awaitingDepositAmount = true;

    let extraInstructions = '';
    if (method.currency === 'USDT' || method.currency === 'TRX') {
        extraInstructions = `\n\n🔐 <b>Importante:</b>\n- Envía el monto exacto en ${escapeHTML(method.currency)} a la dirección indicada.\n- Asegúrate de usar la red correcta: ${escapeHTML(method.confirm && method.confirm.includes('TRC20') ? 'TRC-20' : method.confirm && method.confirm.includes('BEP20') ? 'BEP-20' : method.confirm || 'la red especificada')}.\n- La captura debe mostrar claramente el hash de la transacción (TXID) y el monto.`;
    }

    const minLine = (method.min_amount !== null && method.min_amount !== undefined) ? `Mínimo: ${escapeHTML(String(method.min_amount))} ${escapeHTML(method.currency)}\n\n` : '';

    await safeEdit(ctx,
        `🧾 <b>${escapeHTML(method.name)}</b>\n` +
        `Moneda: ${escapeHTML(method.currency)}\n` +
        `Datos: <code>${escapeHTML(method.card)}</code>\n` +
        `Confirmar / Red: <code>${escapeHTML(method.confirm)}</code>\n` +
        `${minLine}` +
        `${extraInstructions}\n\n` +
        `📥 <b>Por favor, envía el monto transferido</b> con la moneda (ej: <code>500 CUP</code> o <code>10 USD</code>, etc).`,
        null
    );
});

bot.action('withdraw', async (ctx) => {
    // Refrescar saldo desde la BD
    const { data: freshUser } = await supabase.from('users').select('*').eq('telegram_id', ctx.from.id).single();
    if (freshUser) ctx.dbUser = freshUser;

    // Limpiar cualquier session state de retiros previos para evitar interferencias
    const session = ctx.session;
    if (session) {
        delete session.awaitingWithdrawAmount;
        delete session.withdrawMethod;
        delete session.withdrawTemplateKey;
        delete session.withdrawAmount;
        delete session.withdrawCurrency;
        delete session.withdrawAmountUSD;
        delete session.awaitingWithdrawWallet;
        delete session.withdrawWallet;
        delete session.awaitingWithdrawNetwork;
        delete session.withdrawNetwork;
        delete session.awaitingWithdrawAccountCard;
        delete session.withdrawAccountCard;
        delete session.awaitingWithdrawAccountMobile;
        delete session.withdrawAccountMobile;
        delete session.awaitingWithdrawAccount;
        delete session.withdrawRequest;
        delete session.withdrawFlowAllowed;
    }

    const available = await isWithdrawTime();

    if (!available) {
        const start = await getWithdrawTimeStart();
        const end = await getWithdrawTimeEnd();
        const startStr = moment.tz(TIMEZONE).startOf('day').add(start, 'hours').format('h:mm A');
        const endStr = moment.tz(TIMEZONE).startOf('day').add(end, 'hours').format('h:mm A');
        await ctx.answerCbQuery(
            `\n\n⏰ Los retiros están disponibles de ${startStr} a ${endStr} (hora Cuba). Por favor, intenta en ese horario.`,
            { show_alert: true }
        );
        return;
    }

    const { data: pendingWd } = await supabase
        .from('withdraw_requests')
        .select('id')
        .eq('user_id', ctx.from.id)
        .eq('status', 'pending')
        .limit(1);

    if (pendingWd && pendingWd.length > 0) {
        await ctx.answerCbQuery(
            '⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.',
            { show_alert: true }
        );
        return;
    }

    if (ctx.session) ctx.session.withdrawFlowAllowed = true;

    const { data: methods } = await supabase
        .from('withdraw_methods')
        .select('*')
        .order('name', { ascending: true });

    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('❌ Por el momento no hay métodos de retiro disponibles. Intenta más tarde.', { show_alert: true });
        return;
    }

    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `wit_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Volver', 'my_money')]);

    await safeEdit(ctx, '📤 <b>Selecciona un método de retiro:</b>', Markup.inlineKeyboard(buttons));
});

bot.action(/^wit_(\d+)$/, async (ctx) => {
    const methodId = parseInt(ctx.match[1]);
    const { data: method } = await supabase
        .from('withdraw_methods')
        .select('*')
        .eq('id', methodId)
        .single();

    if (!method) {
        await ctx.answerCbQuery('Método no encontrado. Por favor, selecciona otro.', { show_alert: true });
        return;
    }

    ctx.session.withdrawMethod = method;
    // Guardar la clave de plantilla exacta al pulsar el botón (ej: 'CUP', 'USD', 'USDT')
    ctx.session.withdrawTemplateKey = canonicalizeCurrency(method.currency);
    // Inicializar el flujo de retiro según la moneda:
    // - Para cripto: pedir wallet primero
    // - Para CUP/USD/MLC: pedir datos de cuenta (tarjeta/telefono) en pasos separados
    if (method.currency === 'USDT' || method.currency === 'TRX') {
        ctx.session.awaitingWithdrawWallet = true;
    } else {
        // Primer paso para métodos no-cripto: pedir tarjeta / datos iniciales
        ctx.session.awaitingWithdrawAccountCard = true;
    }

    const user = ctx.dbUser;
    // Obtener mínimo desde el método de retiro en la BD (sin mínimos globales)
    const methodMin = method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : 0;

    let saldoEnMoneda = 0;
    let mensajeSaldo = '';
    let balanceForTemplate = '0.00';
    // Calcular saldo real: sumar CUP + USD convertido a CUP, luego convertir al currency de la plantilla
    const cupBalance0 = parseFloat(user.cup) || 0;
    const usdBalance0 = parseFloat(user.usd) || 0;
    const rateUSD0 = await getExchangeRateUSD();
    const totalAvailableCUP0 = cupBalance0 + (usdBalance0 * rateUSD0);

    if (method.currency === 'USD') {
        // Para retiros en USD usar únicamente el saldo USD
        balanceForTemplate = usdBalance0.toFixed(2);
        mensajeSaldo = `💵 USD real disponible: ${usdBalance0.toFixed(2)}`;
    } else {
        const balanceConverted0 = await convertFromCUP(totalAvailableCUP0, method.currency);
        balanceForTemplate = balanceConverted0.toFixed(2);
        if (method.currency === 'CUP') {
            mensajeSaldo = `🇨🇺 CUP real disponible: ${totalAvailableCUP0.toFixed(2)}`;
        } else {
            mensajeSaldo = `💰 Equivalente disponible: ${balanceConverted0.toFixed(2)} ${method.currency}`;
        }
    }

    let instruccionesAdicionales = '';
    if (method.currency === 'USDT' || method.currency === 'TRX') {
        instruccionesAdicionales = `\n\n🔐 <b>Para retiros en ${method.currency}:</b>\n` +
            `- Después de confirmar el monto, te pediré por separado:\n` +
            `   • Dirección de wallet\n` +
            `   • Red (ej: TRC-20 para USDT, sugerida: ${!emptyInstruction(method.confirm) ? method.confirm : 'la que corresponda'})\n` +
            `- Asegúrate de usar la red correcta para evitar pérdidas.`;
    }

    // Intentar obtener plantilla específica para la moneda usando la clave guardada
    const currencyCode = ctx.session.withdrawTemplateKey || canonicalizeCurrency(method.currency);
    const templates = getWithdrawalTemplate(currencyCode, balanceForTemplate, methodMin, method.currency, method);
    if (templates && templates.length >= 1) {
        // Enviar solo el primer mensaje de la plantilla y continuar el flujo paso a paso
        await safeEdit(ctx,
            `Has elegido <b>${escapeHTML(method.name)}</b> (moneda: ${method.currency}).\n` + templates[0],
            null
        );
    } else {
        // No usar fallback: cancelar flujo y notificar al usuario
        delete ctx.session.awaitingWithdrawWallet;
        delete ctx.session.awaitingWithdrawAccountCard;
        delete ctx.session.withdrawMethod;
        delete ctx.session.withdrawTemplateKey;
        await ctx.reply(`⚠️ El método seleccionado (${escapeHTML(method.name)} - ${escapeHTML(method.currency)}) no tiene plantilla válida para continuar. Por favor, contacta al administrador.`, getMainKeyboard(ctx));
        return;
    }
});

bot.action('transfer', async (ctx) => {
    // Refrescar saldo desde la BD
    const { data: freshUser } = await supabase.from('users').select('*').eq('telegram_id', ctx.from.id).single();
    if (freshUser) ctx.dbUser = freshUser;

    // Verificar que el usuario tenga saldo principal (sin contar el bono)
    const user = ctx.dbUser;
    const cup = parseFloat(user.cup) || 0;
    const usd = parseFloat(user.usd) || 0;
    const totalCUP = cup + (usd * await getExchangeRateUSD());
    if (totalCUP <= 0) {
        await ctx.answerCbQuery('⚠️ No tienes saldo disponible para transferir', { show_alert: true });
        return;
    }

    // Paso 1: elegir moneda (código existente)
    ctx.session.awaitingTransferCurrency = true;
    const currencyButtons = [
        [Markup.button.callback('🇨🇺 CUP', 'transfer_currency_CUP'), Markup.button.callback('💵 USD', 'transfer_currency_USD')],
        [Markup.button.callback('◀ Cancelar', 'my_money')]
    ];
    await safeEdit(ctx, '🔄 <b>Transferir saldo a otro usuario</b>\n\nSelecciona la moneda que deseas transferir:', Markup.inlineKeyboard(currencyButtons));
});

// Acción para elegir moneda de transferencia
bot.action(/^transfer_currency_(CUP|USD)$/, async (ctx) => {
    const currency = ctx.match[1];
    ctx.session.transferCurrency = currency;

    // Obtener mínimo configurado (admin o fallback)
    const minAmount = await getTransferMin(currency);

    let minLine = '';
    if (minAmount !== null && minAmount > 0) {
        minLine = `\nMínimo: ${minAmount} ${currency}`;
    }

    ctx.session.awaitingTransferTarget = true;
    delete ctx.session.awaitingTransferCurrency;

    await safeEdit(ctx,
        '🔄 <b>Transferir saldo a otro usuario</b>\n\n' +
        'Envía el <b>nombre de usuario</b> de Telegram (ej: @usuario) de la persona a la que deseas transferir.\n' +
        'También puedes usar su ID numérico si lo conoces.' +
        minLine +
        '\n\n\n\nPor favor, ingresa el usuario:',
        null
    );
});

bot.action('my_bets', async (ctx) => {
    const uid = ctx.from.id;
    const { data: bets } = await supabase
        .from('bets')
        .select('*')
        .eq('user_id', uid)
        .order('placed_at', { ascending: false })
        .limit(5);

    if (!bets || bets.length === 0) {
        await safeEdit(ctx,
            '📭 No tienes jugadas registradas. ¡Anímate a participar! 🎲\n\n' +
            'Selecciona "🎲 Jugar" en el menú para empezar.',
            getMainKeyboard(ctx)
        );
    } else {
        const text = await buildLastBetsText(bets);
        await safeEdit(ctx, text, getMainKeyboard(ctx));
    }
});

bot.action('referrals', async (ctx) => {
    const uid = ctx.from.id;
    const { count } = await supabase
        .from('users')
        .select('*', { count: 'exact', head: true })
        .eq('ref_by', uid);

    const botInfo = await ctx.telegram.getMe();
    const referralRate = await getReferralCommissionRate();
    const link = `https://t.me/${botInfo.username}?start=${uid}`;

    await safeEdit(ctx,
        `💸 <b>¡GANA DINERO EXTRA INVITANDO AMIGOS! 💰</b>\n\n` +
        `🎯 <b>¿Cómo funciona?</b>\n` +
        `1️⃣ Comparte tu enlace personal con amigos\n` +
        `2️⃣ Cuando se registren y jueguen, tú ganas una comisión\n` +
        `3️⃣Recibirás un ${formatReferralPercent(referralRate)}% del monto de CADA apuesta que realicen\n` +
        `4️⃣ ¡Es automático y para siempre! 🔄\n\n` +
        `🔥 Sin límites, sin topes, sin esfuerzo.\n\n` +
        `📲 <b>Tu enlace mágico:</b> 👇\n` +
        `<code>${escapeHTML(link)}</code>\n\n` +
        `📊 <b>Tus estadísticas:</b>\n` +
        `👥 Referidos registrados: ${count || 0}\n\n` +
        `¡Comparte y empieza a ganar hoy mismo!`,
        getMainKeyboard(ctx)
    );
});

bot.action('how_to_play', async (ctx) => {
    await safeEdit(ctx,
        '📩 <b>¿Necesitas ayuda?</b>\n\n' +
        'Puedes escribirnos directamente en este chat. Nuestro equipo de soporte te responderá a la mayor brevedad.\n\n',
        Markup.inlineKeyboard([[Markup.button.callback('◀ Volver al inicio', 'main')]])
    );
});

// bot.action('admin_change_token', async (ctx) => {
//     if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
//     ctx.session.adminAction = 'change_bot_token';
//     await ctx.reply('🔐 Envía el nuevo <b>BOT_TOKEN</b> que te dio @BotFather:', { parse_mode: 'HTML' });
//     await ctx.answerCbQuery();
// });

bot.action('admin_panel', async (ctx) => {
    if (!isAdmin(ctx.from.id) && !hasAnyRole(ctx.from.id)) {
        await ctx.answerCbQuery('⛔ No autorizado.', { show_alert: true });
        return;
    }
    if (isAdmin(ctx.from.id)) {
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>\nSelecciona una opción:', adminPanelKbd());
    } else {
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>\nSelecciona una opción:', subadminPanelKbd(ctx.from.id));
    }
});

function subadminPanelKbd(userId) {
    const buttons = [];
    buttons.push([Markup.button.callback('📋 Ver datos actuales', 'adm_view')]);
    buttons.push([Markup.button.callback('◀ Menú principal', 'main')]);
    return Markup.inlineKeyboard(buttons);
}

// ---------- ADMIN: ELIMINAR DIFUSIÓN ----------
bot.action(/delete_broadcast_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) { /* ... */ }

    const originalMsgId = parseInt(ctx.match[1]);
    const recipients = broadcastMap.get(originalMsgId);
    if (!recipients || recipients.length === 0) { /* ... */ }

    let deleted = 0, failed = 0;
    for (const { chat_id, message_id } of recipients) {
        try {
            await bot.telegram.deleteMessage(chat_id, message_id);
            deleted++;
        } catch (e) { failed++; }
    }

    // Limpiar el mapa
    broadcastMap.delete(originalMsgId);

    // 🔥 Eliminar también el mensaje original del admin
    try {
        await bot.telegram.deleteMessage(ctx.chat.id, originalMsgId);
    } catch (e) { /* ignorar si ya no existe */ }

    // Eliminar el mensaje del bot (el que contiene el botón)
    try { await ctx.deleteMessage(); } catch (e) {}

    await ctx.answerCbQuery(`✅ Difusión eliminada (${deleted} eliminados, ${failed} fallidos)`);
});

bot.action('admin_sessions', async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;
    await showRegionsMenu(ctx);
});

async function showRegionsMenu(ctx) {
    const buttons = [
        [Markup.button.callback('🦩 Florida', 'sess_region_Florida')],
        [Markup.button.callback('🍑 Georgia', 'sess_region_Georgia')],
        [Markup.button.callback('🗽 Nueva York', 'sess_region_Nueva York')],
        [Markup.button.callback('◀ Volver a Admin', 'admin_panel')]
    ];
    await safeEdit(ctx, '🎰 <b>Gestionar sesiones de juego</b>\n\nSelecciona una región:', Markup.inlineKeyboard(buttons));
}

bot.action(/sess_region_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;
    const lottery = ctx.match[1];
    await showRegionSessions(ctx, lottery);
});

async function showRegionSessions(ctx, lottery) {
    try {
        const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
        const { data: sessions } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('lottery', lottery)
            .eq('date', today);

        const region = regionMap[lottery];
        if (!region) {
            await ctx.answerCbQuery('❌ Región no válida', { show_alert: true });
            return;
        }
        const schedule = getAllowedHours(region.key);

        let text = `🎰 <b>${region.emoji} ${lottery}</b>\n📅 ${today}\n\n`;
        const buttons = [];

        for (const slot of schedule.slots) {
            const turno = slot.name;
            const session = sessions.find(s => s.time_slot === turno);
            let estado, btnText, callbackData;
            if (session) {
                estado = session.status === 'open' ? '✅ Activa' : '🔴 Cerrada';
                btnText = `${turno} (${estado}) - ${session.status === 'open' ? 'Cerrar' : 'Abrir'}`;
                callbackData = `toggle_session_${session.id}_${session.status}`;
            } else {
                estado = '⚪ Inactiva';
                btnText = `${turno} (${estado}) - Abrir`;
                callbackData = `create_session_${lottery}_${turno}`;
            }
            buttons.push([Markup.button.callback(btnText, callbackData)]);
            text += `• ${turno}: ${estado}\n`;
        }

        buttons.push([Markup.button.callback('◀ Cambiar región', 'admin_sessions')]);
        buttons.push([Markup.button.callback('◀ Volver a Admin', 'admin_panel')]);

        await safeEdit(ctx, text, Markup.inlineKeyboard(buttons));
    } catch (e) {
        console.error(e);
        await ctx.answerCbQuery('❌ Error al cargar sesiones. Intenta más tarde.', { show_alert: true });
    }
};

bot.action(/create_session_(.+)_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;
    try {
        const lottery = ctx.match[1];
        const timeSlot = ctx.match[2];
        const endTime = getEndTimeFromSlot(lottery, timeSlot);
        if (!endTime) {
            await ctx.answerCbQuery(`❌ La hora de cierre para el turno ${timeSlot} ya pasó hoy. No se puede abrir.`, { show_alert: true });
            return;
        }
        const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');

        const { data: existing } = await supabase
            .from('lottery_sessions')
            .select('id')
            .eq('lottery', lottery)
            .eq('date', today)
            .eq('time_slot', timeSlot)
            .maybeSingle();

        if (existing) {
            await ctx.answerCbQuery('❌ Ya existe una sesión para este turno hoy.', { show_alert: true });
            return;
        }

        const { error } = await supabase
            .from('lottery_sessions')
            .insert({
                lottery,
                date: today,
                time_slot: timeSlot,
                status: 'open',
                end_time: endTime.toISOString()
            });

        if (error) throw error;

        await ctx.answerCbQuery('✅ Sesión abierta correctamente');

        const region = regionMap[lottery];
        await broadcastToAllUsers(
            `🎲 <b>¡SESIÓN ABIERTA!</b> 🎲\n\n` +
            `✨ La región ${region?.emoji || '🎰'} <b>${escapeHTML(lottery)}</b> acaba de abrir su turno de <b>${escapeHTML(timeSlot)}</b>.\n` +
            `💎 ¡Es tu momento! Realiza tus apuestas y llévate grandes premios.\n\n` +
            `⏰ Cierre: ${moment(endTime).tz(TIMEZONE).format('HH:mm')} (hora Cuba)\n` +
            `🍀 ¡La suerte te espera!`
        );

        await showRegionSessions(ctx, lottery);
    } catch (e) {
        console.error(e);
        await ctx.answerCbQuery('❌ Error al abrir sesión. Revisa los logs.', { show_alert: true });
    }
});

bot.action(/toggle_session_(\d+)_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;
    try {
        const sessionId = parseInt(ctx.match[1]);
        const currentStatus = ctx.match[2];
        const newStatus = currentStatus === 'open' ? 'closed' : 'open';

        const { error } = await supabase
            .from('lottery_sessions')
            .update({ status: newStatus, updated_at: new Date() })
            .eq('id', sessionId);

        if (error) throw error;

        const { data: session } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('id', sessionId)
            .single();

        const region = regionMap[session.lottery];
        if (newStatus === 'open') {
            const endTimeFormatted = session.end_time
                ? moment(session.end_time).tz(TIMEZONE).format('HH:mm')
                : '—';
            await broadcastToAllUsers(
                `🎲 <b>¡SESIÓN ABIERTA!</b> 🎲\n\n` +
                `✨ La región ${region?.emoji || '🎰'} <b>${escapeHTML(session.lottery)}</b> acaba de abrir su turno de <b>${escapeHTML(session.time_slot)}</b>.\n` +
                `💎 ¡Es tu momento! Realiza tus apuestas y llévate grandes premios.\n\n` +
                `⏰ Cierre: ${endTimeFormatted} (hora Cuba)\n` +
                `🍀 ¡La suerte te espera!`
            );
        } else if (newStatus === 'closed') {
            await broadcastToAllUsers(
                `🔴 <b>SESIÓN CERRADA</b>\n\n` +
                `🎰 ${region?.emoji || '🎰'} <b>${escapeHTML(session.lottery)}</b> - Turno <b>${escapeHTML(session.time_slot)}</b>\n` +
                `📅 Fecha: ${session.date}\n\n` +
                `❌ Ya no se reciben más apuestas para esta sesión.\n` +
                `🔢 Pronto anunciaremos el número ganador. ¡Mantente atento!`
            );

            // Notificación con botón de ver apuestas (solo subadmins con privilegio) - cierre manual
            await notifySessionExporters(session);
        }

        await ctx.answerCbQuery(newStatus === 'open' ? '✅ Sesión abierta' : '🔴 Sesión cerrada');
        await showRegionSessions(ctx, session.lottery);
    } catch (e) {
        console.error(e);
        await ctx.answerCbQuery('❌ Error al cambiar estado. Intenta más tarde.', { show_alert: true });
    }
});

// ========== ADMIN: AÑADIR MÉTODOS ==========
bot.action('adm_add_dep', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    ctx.session.adminAction = 'add_dep';
    ctx.session.adminStep = 1;
    await ctx.reply('➕ <b>Añadir nuevo método de DEPÓSITO</b>\n\nPaso 1/4: Escribe el <b>nombre</b> del método (ej: "USDT-TRC20", "Transfermovil CUP"):', { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_add_wit', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    ctx.session.adminAction = 'add_wit';
    ctx.session.adminStep = 1;
    await ctx.reply('➕ <b>Añadir nuevo método de RETIRO</b>\n\nPaso 1/4: Escribe el <b>nombre</b> del método (ej: "Efectivo USD", "USDT-BEP20"):', { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_edit_dep', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: methods } = await supabase.from('deposit_methods').select('*').order('name');
    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('No hay métodos de depósito para editar.', { show_alert: true });
        return;
    }
    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `edit_dep_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('✏️ <b>Editar método de DEPÓSITO</b>\nSelecciona el método que deseas modificar:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action('adm_edit_wit', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: methods } = await supabase.from('withdraw_methods').select('*').order('name');
    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('No hay métodos de retiro para editar.', { show_alert: true });
        return;
    }
    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `edit_wit_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('✏️ <b>Editar método de RETIRO</b>\nSelecciona el método que deseas modificar:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action('adm_delete_dep', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: methods } = await supabase.from('deposit_methods').select('*').order('name');
    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('No hay métodos de depósito para eliminar.', { show_alert: true });
        return;
    }
    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `delete_dep_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('🗑 <b>Eliminar método de DEPÓSITO</b>\nSelecciona el método que deseas eliminar:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action('adm_delete_wit', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: methods } = await supabase.from('withdraw_methods').select('*').order('name');
    if (!methods || methods.length === 0) {
        await ctx.answerCbQuery('No hay métodos de retiro para eliminar.', { show_alert: true });
        return;
    }
    const buttons = methods.map(m => [Markup.button.callback(`${m.name} (${m.currency})`, `delete_wit_${m.id}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('🗑 <b>Eliminar método de RETIRO</b>\nSelecciona el método que deseas eliminar:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action(/edit_dep_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const methodId = parseInt(ctx.match[1]);
    const { data: method } = await supabase.from('deposit_methods').select('*').eq('id', methodId).single();
    if (!method) {
        await ctx.answerCbQuery('Método no encontrado.', { show_alert: true });
        return;
    }
    ctx.session.editMethodId = methodId;
    ctx.session.editMethodType = 'deposit';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'choose_field';

    const buttons = [
        [Markup.button.callback('✏️ Nombre', 'edit_field_name')],
        [Markup.button.callback('✏️ Moneda', 'edit_field_currency')],
        [Markup.button.callback('✏️ Datos (card)', 'edit_field_card')],
        [Markup.button.callback('✏️ Confirmar / Red', 'edit_field_confirm')],
        [Markup.button.callback('✏️ Límite mínimo', 'edit_field_min_amount')],
        [Markup.button.callback('✏️ Límite máximo', 'edit_field_max_amount')],
        [Markup.button.callback('◀ Cancelar', 'admin_panel')]
    ];
    await ctx.reply(
        `✏️ Editando método <b>${escapeHTML(method.name)}</b> (ID: ${methodId})\n\n` +
        `Valores actuales:\n` +
        `📛 Nombre: ${escapeHTML(method.name)}\n` +
        `💱 Moneda: ${method.currency}\n` +
        `💳 Datos: ${escapeHTML(method.card)}\n` +
        `✅ Confirmar/Red: ${escapeHTML(method.confirm)}\n` +
        `📉 Mín: ${method.min_amount !== null ? method.min_amount : '-'}\n` +
        `📈 Máx: ${method.max_amount !== null ? method.max_amount : '-'}\n\n` +
        `¿Qué campo deseas modificar?`,
        Markup.inlineKeyboard(buttons)
    );
    await ctx.answerCbQuery();
});

bot.action(/edit_wit_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const methodId = parseInt(ctx.match[1]);
    const { data: method } = await supabase.from('withdraw_methods').select('*').eq('id', methodId).single();
    if (!method) {
        await ctx.answerCbQuery('Método no encontrado.', { show_alert: true });
        return;
    }
    ctx.session.editMethodId = methodId;
    ctx.session.editMethodType = 'withdraw';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'choose_field';

    const buttons = [
        [Markup.button.callback('✏️ Nombre', 'edit_field_name')],
        [Markup.button.callback('✏️ Moneda', 'edit_field_currency')],
        [Markup.button.callback('✏️ Datos (card)', 'edit_field_card')],
        [Markup.button.callback('✏️ Confirmar / Red', 'edit_field_confirm')],
        [Markup.button.callback('✏️ Límite mínimo', 'edit_field_min_amount')],
        [Markup.button.callback('✏️ Límite máximo', 'edit_field_max_amount')],
        [Markup.button.callback('◀ Cancelar', 'admin_panel')]
    ];
    await ctx.reply(
        `✏️ Editando método <b>${escapeHTML(method.name)}</b> (ID: ${methodId})\n\n` +
        `Valores actuales:\n` +
        `📛 Nombre: ${escapeHTML(method.name)}\n` +
        `💱 Moneda: ${method.currency}\n` +
        `💳 Datos: ${escapeHTML(method.card)}\n` +
        `✅ Confirmar/Red: ${escapeHTML(method.confirm)}\n` +
        `📉 Mín: ${method.min_amount !== null ? method.min_amount : '-'}\n` +
        `📈 Máx: ${method.max_amount !== null ? method.max_amount : '-'}\n\n` +
        `¿Qué campo deseas modificar?`,
        Markup.inlineKeyboard(buttons)
    );
    await ctx.answerCbQuery();
});

bot.action('edit_field_name', async (ctx) => {
    ctx.session.editField = 'name';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía el <b>nuevo nombre</b> del método:');
    await ctx.answerCbQuery();
});

bot.action('edit_field_currency', async (ctx) => {
    ctx.session.editField = 'currency';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía la <b>nueva moneda</b> (CUP, USD, USDT, TRX, MLC):');
    await ctx.answerCbQuery();
});

bot.action('edit_field_card', async (ctx) => {
    ctx.session.editField = 'card';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía el <b>nuevo dato</b> (número de cuenta, dirección wallet, etc.):');
    await ctx.answerCbQuery();
});

bot.action('edit_field_confirm', async (ctx) => {
    ctx.session.editField = 'confirm';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía el <b>nuevo dato de confirmación / red sugerida</b> (para cripto, la red; para otros, número a confirmar):');
    await ctx.answerCbQuery();
});

bot.action('edit_field_min_amount', async (ctx) => {
    ctx.session.editField = 'min_amount';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía el <b>nuevo límite mínimo</b> (0 = sin límite):');
    await ctx.answerCbQuery();
});

bot.action('edit_field_max_amount', async (ctx) => {
    ctx.session.editField = 'max_amount';
    ctx.session.adminAction = 'edit_method';
    ctx.session.editStep = 'awaiting_value';
    await ctx.reply('✏️ Envía el <b>nuevo límite máximo</b> (0 = sin límite):');
    await ctx.answerCbQuery();
});

bot.action(/confirm_delete_dep_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const methodId = parseInt(ctx.match[1]);
    const { error } = await supabase.from('deposit_methods').delete().eq('id', methodId);
    if (error) {
        await ctx.reply(`❌ Error al eliminar: ${error.message}`);
    } else {
        await ctx.reply('✅ Método de DEPÓSITO eliminado correctamente.');
    }
    await ctx.answerCbQuery();
    await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
});

bot.action(/confirm_delete_wit_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const methodId = parseInt(ctx.match[1]);
    const { error } = await supabase.from('withdraw_methods').delete().eq('id', methodId);
    if (error) {
        await ctx.reply(`❌ Error al eliminar: ${error.message}`);
    } else {
        await ctx.reply('✅ Método de RETIRO eliminado correctamente.');
    }
    await ctx.answerCbQuery();
    await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
});

bot.action('adm_set_rate_usd', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const rate = await getExchangeRateUSD();
    ctx.session.adminAction = 'set_rate_usd';
    await ctx.reply(`💰 <b>Tasa USD/CUP actual:</b> 1 USD = ${rate} CUP\n\nEnvía la nueva tasa (solo número, ej: 120):`, { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_set_rate_mlc', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const rate = await getExchangeRateMLC();
    ctx.session.adminAction = 'set_rate_mlc';
    await ctx.reply(`💰 <b>Tasa MLC/CUP actual:</b> 1 MLC = ${rate} CUP\n\nEnvía la nueva tasa (solo número, ej: 120):`, { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_set_rate_usdt', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const rate = await getExchangeRateUSDT();
    ctx.session.adminAction = 'set_rate_usdt';
    await ctx.reply(`💰 <b>Tasa USDT/CUP actual:</b> 1 USDT = ${rate} CUP\n\nEnvía la nueva tasa (solo número, ej: 110):`, { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_set_rate_trx', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const rate = await getExchangeRateTRX();
    ctx.session.adminAction = 'set_rate_trx';
    await ctx.reply(`💰 <b>Tasa TRX/CUP actual:</b> 1 TRX = ${rate} CUP\n\nEnvía la nueva tasa (solo número, ej: 1.5):`, { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

function formatRateDelta(diff) {
    if (diff == null || diff === 0) return '';
    const arrow = diff > 0 ? '🔺' : '🔻';
    const val = parseFloat(diff.toFixed(2));
    return ` ${arrow}${val > 0 ? '+' : ''}${val}`;
}

bot.action('adm_send_rate_update', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    try {
        const rates = await getExchangeRates();
        const currentRates = { rate: rates.rate, rate_usdt: rates.rate_usdt, rate_trx: rates.rate_trx, rate_mlc: rates.rate_mlc };
        const prev = bot.lastBroadcastRates;
        if (prev &&
            prev.rate === rates.rate &&
            prev.rate_usdt === rates.rate_usdt &&
            prev.rate_trx === rates.rate_trx &&
            prev.rate_mlc === rates.rate_mlc) {
            await ctx.answerCbQuery('❌ Estas tasas ya están registradas.', { show_alert: true });
            return;
        }
        bot.lastBroadcastRates = currentRates;
        await ctx.answerCbQuery();
        const now = moment().tz(TIMEZONE);
        const dateStr = now.format('DD/MM/YYYY');
        const timeStr = now.format('h:mm A');

        const lines = [
            '💹 Tasas de Cambio del Día',
            '🕐 Actualizado por ADMIN:',
            `📅 ${dateStr} ${timeStr}`,
            '',
            'Mercado Informal',
        ];

        lines.push(`💵 USD: ${rates.rate.toFixed(2)} CUP${formatRateDelta(prev ? rates.rate - prev.rate : null)}`);
        lines.push(`🪙 USDT: ${rates.rate_usdt.toFixed(2)} CUP${formatRateDelta(prev ? rates.rate_usdt - prev.rate_usdt : null)}`);
        lines.push(`🪙 TRX: ${rates.rate_trx.toFixed(2)} CUP${formatRateDelta(prev ? rates.rate_trx - prev.rate_trx : null)}`);
        lines.push(`🏦 MLC: ${rates.rate_mlc.toFixed(2)} CUP${formatRateDelta(prev ? rates.rate_mlc - prev.rate_mlc : null)}`);

        lines.push('');
        lines.push('📊 Tasas actualizadas.');
        lines.push('');
        lines.push('🔄 ¡Listo para tus transacciones!');

        const message = lines.join('\n');
        await broadcastToAllUsers(message);
        await ctx.reply('✅ Mensaje de tasas enviado a todos los usuarios.');
    } catch (e) {
        console.error('[AdminSendRates] Error:', e.message);
        await ctx.reply('❌ Error al enviar la actualización de tasas.');
    }
});

bot.action('adm_set_referral_rate', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const current = await getReferralCommissionRate();
    ctx.session.adminAction = 'set_referral_rate';
    await ctx.reply(
        `📈 <b>Comisión por referidos actual:</b> ${formatReferralPercent(current)}%\n\n` +
        `Envía el nuevo porcentaje (por ej., 5 para 5%):`,
        { parse_mode: 'HTML' }
    );
    await ctx.answerCbQuery();
});

bot.action('adm_min_withdraw', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const current = await getMinWithdrawUSD();
    const rate = await getExchangeRateUSD();
    ctx.session.adminAction = 'set_min_withdraw';
    await ctx.reply(`💰 <b>Mínimo de retiro actual:</b> ${current} USD (equivale a ${(current * rate).toFixed(2)} CUP)\n\nEnvía el nuevo mínimo en USD (solo número, ej: 2):`, { parse_mode: 'HTML' });
    await ctx.answerCbQuery();
});

bot.action('adm_set_prices', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: prices } = await supabase.from('play_prices').select('*');
    const buttons = prices.map(p => [Markup.button.callback(p.bet_type, `set_price_${p.bet_type}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('🎲 <b>Configurar precios y pagos</b>\nElige el tipo de jugada que deseas modificar:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action(/set_price_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const betType = ctx.match[1];
    ctx.session.adminAction = 'set_price';
    ctx.session.betType = betType;
    ctx.session.priceStep = 1;
    await ctx.reply(
        `⚙️ Configurando precios para <b>${betType}</b>\n\n` +
        `Paso 1/3: Ingresa el multiplicador de premio (ej: 500):`,
        { parse_mode: 'HTML' }
    );
    await ctx.answerCbQuery();
});

bot.action('adm_min_per_bet', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const { data: prices } = await supabase.from('play_prices').select('*');
    const buttons = prices.map(p => [Markup.button.callback(p.bet_type, `set_min_${p.bet_type}`)]);
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);
    await ctx.reply('💰 <b>Configurar montos mínimos y máximos por jugada</b>\nElige el tipo de jugada:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action(/set_min_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const betType = ctx.match[1];
    ctx.session.adminAction = 'set_min';
    ctx.session.betType = betType;
    ctx.session.minStep = 1;
    await ctx.reply(
        `⚙️ Configurando límites para <b>${betType}</b>\n\n` +
        `Paso 1/4: Ingresa el <b>monto mínimo en CUP</b> (0 = sin mínimo):`,
        { parse_mode: 'HTML' }
    );
    await ctx.answerCbQuery();
});

bot.action('adm_view', async (ctx) => {
    if (!isAdmin(ctx.from.id) && !hasAnyRole(ctx.from.id)) {
        await ctx.answerCbQuery('⛔ No autorizado.', { show_alert: true });
        return;
    }
    const rates = await getExchangeRates();
    const bonusDefault = await getBonusCupDefault();
    const refRate = await getReferralCommissionRate();
    const { data: depMethods } = await supabase.from('deposit_methods').select('*');
    const { data: witMethods } = await supabase.from('withdraw_methods').select('*');
    const { data: prices } = await supabase.from('play_prices').select('*');
    const minTransCup = await getTransferMin('CUP');
    const minTransUsd = await getTransferMin('USD');

    let text = `💰 <b>Tasas de cambio:</b>\n`;
    text += `USD/CUP: 1 USD = ${rates.rate} CUP\n`;
    text += `USDT/CUP: 1 USDT = ${rates.rate_usdt} CUP\n`;
    text += `TRX/CUP: 1 TRX = ${rates.rate_trx} CUP\n`;
    text += `MLC/CUP: 1 MLC = ${rates.rate_mlc} CUP\n\n`;
    text += `🔄 <b>Mínimos de transferencia:</b>\n`;
    text += `  CUP: ${minTransCup !== null ? minTransCup : '-'} CUP\n`;
    text += `  USD: ${minTransUsd !== null ? minTransUsd : '-'} USD\n\n`;
    text += `📥 <b>Métodos de DEPÓSITO:</b>\n`;
    depMethods?.forEach(m => text += `  ID ${m.id}: ${escapeHTML(m.name)} (${m.currency}) - ${escapeHTML(m.card)} / ${escapeHTML(m.confirm)} | Mín: ${m.min_amount !== null ? m.min_amount : '-'} | Máx: ${m.max_amount !== null ? m.max_amount : '-'}\n`);
    text += `\n📤 <b>Métodos de RETIRO:</b>\n`;
    witMethods?.forEach(m => text += `  ID ${m.id}: ${escapeHTML(m.name)} (${m.currency}) - ${escapeHTML(m.card)} / ${escapeHTML(m.confirm)} | Mín: ${m.min_amount !== null ? m.min_amount : '-'} | Máx: ${m.max_amount !== null ? m.max_amount : '-'}\n`);
    text += `\n🎲 <b>Precios por jugada (globales):</b>\n`;
    prices?.forEach(p => text += 
        `  ${formatBetTypeLabel(p.bet_type)}: Pago x${p.payout_multiplier || 0}  |  Mín: ${p.min_cup||0} CUP / ${p.min_usd||0} USD  |  Máx: ${p.max_cup||'∞'} CUP / ${p.max_usd||'∞'} USD\n`
    );
    text += `\n🎁 <b>Bono de bienvenida:</b> ${bonusDefault} CUP\n`;
    text += `📈 <b>Comisión por referidos:</b> ${formatReferralPercent(refRate)}%\n`;

    await safeEdit(ctx, text, Markup.inlineKeyboard([[Markup.button.callback('◀ Volver a Admin', 'admin_panel')]]));
});

bot.action('admin_winning', async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;

    const { data: autoCfg } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'auto_publish_enabled')
        .maybeSingle();
    if ((autoCfg?.value || 'false') === 'true') {
        await ctx.reply('❌ No se puede publicar manualmente porque está activada la publicación automática.');
        await ctx.answerCbQuery();
        return;
    }

    const { data: closedSessions } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('status', 'closed')
        .order('date', { ascending: false });

    const { data: published } = await supabase
        .from('winning_numbers')
        .select('lottery, date, time_slot');

    const publishedSet = new Set(published?.map(p => `${p.lottery}|${p.date}|${p.time_slot}`) || []);

    const availableSessions = closedSessions.filter(s =>
        !publishedSet.has(`${s.lottery}|${s.date}|${s.time_slot}`)
    );

    if (availableSessions.length === 0) {
        await ctx.reply('🔢 No hay sesiones cerradas pendientes de publicar. Todas las sesiones tienen números ganadores registrados.');
        return;
    }

    const buttons = availableSessions.map(s => {
        const region = regionMap[s.lottery];
        return [Markup.button.callback(
            `${region?.emoji || '🎰'} ${s.lottery} - ${s.date} (${s.time_slot})`,
            `publish_win_${s.id}`
        )];
    });
    buttons.push([Markup.button.callback('◀ Cancelar', 'admin_panel')]);

    await ctx.reply('🔢 <b>Publicar números ganadores</b>\nSelecciona la sesión para la cual deseas ingresar el número ganador:', Markup.inlineKeyboard(buttons));
    await ctx.answerCbQuery();
});

bot.action(/publish_win_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'schedule_manager'))) return;
    const sessionId = parseInt(ctx.match[1]);
    ctx.session.winningSessionId = sessionId;
    ctx.session.adminAction = 'winning_numbers';
    await ctx.reply(
        '✍️ <b>Ingresa el número ganador de 7 DÍGITOS</b>\n' +
        'Formato: centena (3) + cuarteta (4). Ejemplo: <code>5173262</code> o <code>517 3262</code>\n\n' +
        'Se desglosará automáticamente en:\n' +
        '• Centena: primeros 3 dígitos\n' +
        '• Fijo: últimos 2 de la centena\n' +
        '• Corridos: 3 pares consecutivos de la cuarteta (pares 1-2, 2-3 y 3-4)\n' +
        '• Parlet: combinaciones de fijo, primeros 2 y últimos 2 de cuarteta',
        { parse_mode: 'HTML' }
    );
    await ctx.answerCbQuery();
});

function formatWinningNumber(num) {
    if (!num || num.length !== 7) return num;
    return num.slice(0, 3) + ' ' + num.slice(3);
}

async function processWinningNumber(sessionId, winningStr, ctx, photoUrl = null) {
    const logReply = (msg, opts) => {
        if (ctx && typeof ctx.reply === 'function') return ctx.reply(msg, opts);
        console.log(`[Publicación automática] ${String(msg).replace(/<[^>]*>/g, '')}`);
        return Promise.resolve();
    };

    winningStr = winningStr.replace(/\s+/g, '');
    if (!/^\d{7}$/.test(winningStr)) {
        await logReply('❌ El número debe tener EXACTAMENTE 7 dígitos. Por favor, inténtalo de nuevo.');
        return false;
    }

    const { data: session } = await supabase
        .from('lottery_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();

    if (!session) {
        await logReply('❌ Sesión no encontrada. Verifica el ID.');
        return false;
    }

    if (session.status !== 'closed') {
        await logReply('❌ La sesión debe estar CERRADA para publicar sus resultados.');
        return false;
    }

    const { data: existingWin } = await supabase
        .from('winning_numbers')
        .select('id')
        .eq('lottery', session.lottery)
        .eq('date', session.date)
        .eq('time_slot', session.time_slot)
        .maybeSingle();

    if (existingWin) {
        await logReply('❌ Esta sesión ya tiene un número ganador publicado. No se puede sobrescribir.');
        return false;
    }

    const { centena, cuarteta, fijo, corridos, normalizedParles } = descomponerNumeroGanador(winningStr);

    const { error: insertError } = await supabase
        .from('winning_numbers')
        .insert({
            lottery: session.lottery,
            date: session.date,
            time_slot: session.time_slot,
            numbers: [winningStr],
            published_at: new Date()
        });

    if (insertError) {
        await logReply(`❌ Error al guardar: ${insertError.message}`);
        return false;
    }

    const { data: multipliers } = await supabase
        .from('play_prices')
        .select('bet_type, payout_multiplier');

    const multiplierMap = {};
    multipliers.forEach(m => { multiplierMap[m.bet_type] = parseFloat(m.payout_multiplier) || 0; });

    const { data: bets } = await supabase
        .from('bets')
        .select('*')
        .eq('session_id', sessionId);

    const formattedWinning = formatWinningNumber(winningStr);
    const BET_TYPE_ORDER = ['fijo', 'corridos', 'centena', 'parle'];

    const userResults = new Map();

    for (const bet of bets || []) {
        const { data: userBefore } = await supabase
            .from('users')
            .select('usd, cup, bonus_cup')
            .eq('telegram_id', bet.user_id)
            .single();

        if (!userResults.has(bet.user_id)) {
            const beforeUsd = parseFloat(userBefore?.usd) || 0;
            const beforeCup = parseFloat(userBefore?.cup) || 0;
            userResults.set(bet.user_id, {
                beforeUsd,
                beforeCup,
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
                    if (numero === centena) ganado = true;
                    break;
                case 'parle':
                    if (normalizedParles.has(normalizeParleValue(numero))) ganado = true;
                    break;
            }

            if (ganado) {
                const itemUsd = itemMontoUsd(item);
                const itemCup = itemMontoCup(item);
                premioTotalUSD += itemUsd * multiplicador;
                premioTotalCUP += itemCup * multiplicador;
                console.log('[ValGanador] GANÓ', {
                    session: sessionId,
                    winning: formattedWinning,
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
                    winning: formattedWinning,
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
            // Mover bono al saldo principal cuando el usuario gana
            let bonusMovedCup = 0;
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
                    bonusMovedCup = bonusVal;
                }

                const updatePayload = { usd: newUsd, cup: newCup, bonus_updated_by_admin: null, updated_at: new Date() };
                if (bonusMovedCup > 0) updatePayload.bonus_cup = 0;

                await supabase
                    .from('users')
                    .update(updatePayload)
                    .eq('telegram_id', userId);

                if (!globalThis.__bonusMovedByUser) globalThis.__bonusMovedByUser = new Map();
                globalThis.__bonusMovedByUser.set(String(userId), bonusMovedCup);
            } catch (e) {
                console.warn('Error moviendo bono al acreditar premio (bot):', e?.message || e);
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
            const typeLabel = escapeHTML(formatBetTypeLabel(betType));
            if (deptResult.won) {
                const bonusMovedCup = (globalThis.__bonusMovedByUser && globalThis.__bonusMovedByUser.get(String(userId))) || 0;

                let text = `🎉 <b>¡FELICIDADES! Has ganado 🏆</b>\n\n` +
                    `🔢 Número ganador: <code>${formattedWinning}</code>\n` +
                    `🎰 ${regionMap[session.lottery]?.emoji || '🎰'} ${escapeHTML(session.lottery)} - ${escapeHTML(session.time_slot)}\n` +
                    `🏷️ Tipo: ${typeLabel}\n` +
                    `💰 Premio: ${deptResult.premioCUP.toFixed(2)} CUP / ${deptResult.premioUSD.toFixed(2)} USD\n` +
                    `✅ El premio ya fue acreditado a tu saldo. ¡Sigue disfrutando!`;

                if (bonusMovedCup > 0) {
                    text += `\n\n🎁 Tu bono de bienvenida de ${bonusMovedCup.toFixed(2)} CUP se ha movido a tu saldo principal.`;
                }

                await bot.telegram.sendMessage(userId, text, { parse_mode: 'HTML' });
            } else {
                await bot.telegram.sendMessage(userId,
                    `🔢 <b>Números ganadores de ${regionMap[session.lottery]?.emoji || '🎰'} ${escapeHTML(session.lottery)} (${session.date} - ${escapeHTML(session.time_slot)})</b>\n\n` +
                    `Número: <code>${formattedWinning}</code>\n` +
                    `🏷️ Tipo: ${typeLabel}\n\n` +
                    `😔 No has ganado esta vez. ¡Sigue intentando!\n\n` +
                    `🍀 ¡Mucha suerte en la próxima!`,
                    { parse_mode: 'HTML' }
                );
            }
        }
    }

    const { data: allUsers } = await supabase
        .from('users')
        .select('telegram_id');

    const botName = await getBotName();
    const publicHeader =
        `📢 <b>NÚMERO GANADOR PUBLICADO - ${escapeHTML(botName)} 🇨🇺</b>\n\n` +
        `🎰 ${regionMap[session.lottery]?.emoji || '🎰'} <b>${escapeHTML(session.lottery)}</b> - Turno <b>${escapeHTML(session.time_slot)}</b>\n` +
        `📅 Fecha: ${session.date}`;
    const publicFooter = `\n\n💬 Revisa tu historial para ver si has ganado. ¡Mucha suerte en las próximas jugadas! 🍀`;
    // Texto completo (manual, o respaldo si falla la foto): incluye el número
    const publicWinningMessage =
        `${publicHeader}\n🔢 Número: <code>${formattedWinning}</code>${publicFooter}`;
    // Automática con foto: el número se ve en la imagen → sin línea de número.
    // Mismo encabezado y, tras 2 saltos de línea, fecha y turno juntos.
    const publicWinningMessagePhoto =
        `📢 <b>NÚMERO GANADOR PUBLICADO - ${escapeHTML(botName)} 🇨🇺</b>\n\n` +
        `📅 Fecha: ${session.date} - Turno ${escapeHTML(session.time_slot)}` +
        `${publicFooter}`;

    // Descargar la foto UNA sola vez antes del bucle y enviarla como archivo
    // subido. Si falla la descarga, intentar con la URL directa (comportamiento
    // anterior) y, como último recurso, mensaje solo-texto.
    let photoBuffer = null;
    if (photoUrl) {
        photoBuffer = await downloadChannelPhoto(photoUrl);
        if (photoBuffer) {
            console.log(`[AutoPublish] Foto del canal descargada (${photoBuffer.length} bytes), se enviará como archivo subido.`);
        } else {
            console.warn('[AutoPublish] No se pudo descargar la foto; se intentará enviar por URL directa.');
        }
    }

    let photoOk = 0;
    let photoUrlFallback = 0;
    let textFallback = 0;

    for (const u of allUsers || []) {
        try {
            let sent = false;
            if (photoBuffer) {
                try {
                    await bot.telegram.sendPhoto(u.telegram_id, { filename: 'resultado.jpg', source: photoBuffer }, { caption: publicWinningMessagePhoto, parse_mode: 'HTML', protect_content: true });
                    sent = true;
                    photoOk++;
                } catch (photoErr) {
                    console.warn(`sendPhoto(buffer) falló para ${u.telegram_id}, probando URL directa:`, photoErr.message);
                }
            }
            if (!sent && photoUrl) {
                try {
                    await bot.telegram.sendPhoto(u.telegram_id, photoUrl, { caption: publicWinningMessagePhoto, parse_mode: 'HTML', protect_content: true });
                    sent = true;
                    photoUrlFallback++;
                } catch (photoErr) {
                    console.warn(`sendPhoto(URL) falló para ${u.telegram_id}, enviando texto:`, photoErr.message);
                }
            }
            if (!sent) {
                await bot.telegram.sendMessage(u.telegram_id, publicWinningMessage, { parse_mode: 'HTML', protect_content: true });
                textFallback++;
            }
            await new Promise(resolve => setTimeout(resolve, 30));
        } catch (e) {
            console.warn(`Error enviando broadcast de ganador a ${u.telegram_id}:`, e.message);
        }
    }

    if (photoUrl) {
        console.log(`[AutoPublish] Resumen broadcast: foto(buffer)=${photoOk}, foto(url)=${photoUrlFallback}, solo-texto=${textFallback}`);
    }

    await logReply(`✅ Números ganadores publicados y premios calculados correctamente.`);
    return true;
}

// ========== SCRAPING NÚMEROS GANADORES DESDE CANAL DE TELEGRAM ==========
function stripHtmlTags(html) {
    return String(html)
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim();
}

function parseChannelResultBlocks(html) {
    const blocks = String(html).split('tgme_widget_message_wrap js-widget_message_wrap');
    const results = [];
    for (const block of blocks) {
        const textMatch = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
        if (!textMatch) continue;
        const timeMatch = block.match(/<time datetime="([^"]+)"/);
        const text = stripHtmlTags(textMatch[1]);
        const lotteryMatch = text.match(/(FLORIDA|GEORGIA|NEW\s?YORK)/i);
        if (!lotteryMatch) continue;
        const numMatch = text.match(/🎰\s*(\d{3})\s*(\d{4})\s*🎰/);
        if (!numMatch) continue;
        const number = (numMatch[1] + numMatch[2]).replace(/\s+/g, '');
        if (!/^\d{7}$/.test(number)) continue;
        // Foto del post en la vista previa web del canal (para publicarla junto al mensaje)
        let photo = null;
        const photoTagMatch = block.match(/tgme_widget_message_photo_wrap[^>]*>/);
        if (photoTagMatch) {
            const urlMatch = photoTagMatch[0].match(/background-image:\s*url\((['"])([^'"]+)\1\)/i);
            if (urlMatch) photo = urlMatch[2].replace(/&amp;/g, '&');
        }
        results.push({
            lottery: String(lotteryMatch[1]).toUpperCase().replace(/\s+/g, ''),
            number,
            time: timeMatch ? new Date(timeMatch[1]) : null,
            photo
        });
    }
    const withPhoto = results.filter(r => r.photo).length;
    console.log(`[AutoPublish] parseChannelResultBlocks: ${blocks.length} bloques HTML, ${results.length} resultados válidos extraídos (${withPhoto} con foto, ${results.length - withPhoto} sin foto)`);
    return results;
}

async function fetchChannelWinningNumber(lotteryKey, channel, minTime, maxTime, referenceTime = null, excludeTimes = null, retries = 2, baseDelay = 2000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`[AutoPublish] Scraping @${channel} (intento ${attempt}/${retries})...`);
            const resp = await axios.get(`https://t.me/s/${channel}`, {
                timeout: 15000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'es-CU,es;q=0.9,en;q=0.8'
                }
            });

            if (resp.status !== 200) {
                console.warn(`[AutoPublish] HTTP ${resp.status} al consultar @${channel}`);
                if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
                continue;
            }

            const results = parseChannelResultBlocks(resp.data);
            console.log(`[AutoPublish] Bloques encontrados en canal: ${results.length} con resultado válido`, results.length > 0 ? results.map(r => `${r.lottery}:${r.number}@${r.time}`).join(', ') : '(ninguno)');
            // Elegir el post más cercano al cierre del turno (referenceTime), nunca uno
            // anterior al sorteo, y evitando números ya asignados a otro turno en esta
            // misma ejecución (excludeTimes). Antes se tomaba el PRIMERO de la ventana,
            // lo que podía acreditar a una sesión el número de un sorteo vecino.
            const refTime = referenceTime || minTime;
            const candidates = results
                .filter(r =>
                    r.lottery === lotteryKey &&
                    r.time &&
                    r.time >= minTime &&
                    r.time <= maxTime &&
                    r.time.getTime() >= refTime.getTime() &&
                    !(excludeTimes && excludeTimes.has(r.time.getTime()))
                )
                .sort((a, b) => Math.abs(a.time.getTime() - refTime.getTime()) - Math.abs(b.time.getTime() - refTime.getTime()));
            const match = candidates[0];
            if (match) {
                console.log(`[AutoPublish] Match encontrado: ${match.lottery} ${match.number} @ ${match.time} | foto=${match.photo ? 'sí' : 'no'}`);
                return match;
            }
            console.log(`[AutoPublish] Sin match para ${lotteryKey} en ventana ${minTime.toISOString()} - ${maxTime.toISOString()}`);
            return null;
        } catch (e) {
            console.warn(`[AutoPublish] Error scraping @${channel} (intento ${attempt}/${retries}):`, e.message);
            if (attempt < retries) await new Promise(r => setTimeout(r, baseDelay * attempt));
        }
    }
    return null;
}

// Descarga la foto del canal nosotros mismos para enviarla como archivo subido
// (evita que los servidores de Telegram tengan que descargar la URL firmada,
// cosa que a veces falla con "failed to get HTTP URL content").
async function downloadChannelPhoto(url) {
    try {
        const resp = await axios.get(url, {
            timeout: 15000,
            responseType: 'arraybuffer',
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36' }
        });
        if (resp.status !== 200 || !resp.data || !resp.data.length) return null;
        return Buffer.from(resp.data);
    } catch (e) {
        console.warn(`[AutoPublish] Error descargando foto del canal:`, e.message);
        return null;
    }
}
// ========== END SCRAPING NÚMEROS GANADORES ==========

// ========== PUBLICACIÓN AUTOMÁTICA DE NÚMEROS GANADORES ==========
async function autoPublishWinningResults() {
    try {
        const { data: configRows } = await supabase
            .from('app_config')
            .select('key, value')
            .in('key', ['auto_publish_enabled', 'auto_publish_channel', 'auto_publish_window', 'auto_publish_failures']);

        const configMap = {};
        (configRows || []).forEach(c => { configMap[c.key] = c.value; });

        if ((configMap.auto_publish_enabled || 'false') !== 'true') {
            console.log('[AutoPublish] Deshabilitado, saltando.');
            return;
        }

        const channel = configMap.auto_publish_channel || 'resultados_de_la_bolita';

        let windowCfg = { min: 10, max: 50 };
        try {
            if (configMap.auto_publish_window) windowCfg = { ...windowCfg, ...JSON.parse(configMap.auto_publish_window) };
        } catch (e) { console.warn('[AutoPublish] auto_publish_window inválido, usando defaults:', e.message); }
        windowCfg.min = parseInt(windowCfg.min) || 10;
        windowCfg.max = parseInt(windowCfg.max) || 50;

        const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');

        const { data: sessions, error: sessErr } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('status', 'closed')
            .eq('date', today);
        if (sessErr) {
            console.error('[AutoPublish] Error consultando sesiones:', sessErr.message);
            return;
        }

        const { data: published, error: pubErr } = await supabase
            .from('winning_numbers')
            .select('lottery, date, time_slot')
            .eq('date', today);
        if (pubErr) {
            console.error('[AutoPublish] Error consultando winning_numbers:', pubErr.message);
            return;
        }

        const publishedSet = new Set((published || []).map(p => `${p.lottery}|${p.date}|${p.time_slot}`));

        console.log(`[AutoPublish] Sesiones cerradas hoy: ${(sessions || []).length} | Ya publicadas: ${(published || []).length} | Canal: @${channel} | Ventana: ${windowCfg.min}-${windowCfg.max} min`);

        const now = Date.now();

        // Números de publicaciones ya asignadas a un turno en esta ejecución, para
        // que un mismo post del canal no se acredite a dos sesiones distintas.
        const usedResultTimes = new Set();

        for (const session of sessions || []) {
            if (publishedSet.has(`${session.lottery}|${session.date}|${session.time_slot}`)) {
                console.log(`[AutoPublish] Saltando ${session.lottery} ${session.time_slot} — ya publicado hoy.`);
                continue;
            }
            if (!session.end_time) {
                console.warn(`[AutoPublish] Saltando ${session.lottery} ${session.time_slot} — sin end_time.`);
                continue;
            }

            const endTime = new Date(session.end_time).getTime();
            const windowStart = endTime + (windowCfg.min * 60000);
            const windowEnd = endTime + ((windowCfg.max + 10) * 60000);

            if (now < windowStart) {
                const minsLeft = Math.ceil((windowStart - now) / 60000);
                console.log(`[AutoPublish] Saltando ${session.lottery} ${session.time_slot} — ventana aún no inicia (${minsLeft} min restantes).`);
                continue;
            }

            const channelLotteryKey = {
                'Florida': 'FLORIDA',
                'Georgia': 'GEORGIA',
                'Nueva York': 'NEWYORK'
            }[session.lottery];
            if (!channelLotteryKey) {
                console.warn(`[AutoPublish] Saltando ${session.lottery} ${session.time_slot} — no se pudo mapear a key de canal.`);
                continue;
            }

            if (now <= windowEnd) {
                console.log(`[AutoPublish] Buscando ganador para ${session.lottery} ${session.time_slot} en @${channel} (ventana ${new Date(windowStart).toISOString()} - ${new Date(windowEnd).toISOString()})...`);
                const winner = await fetchChannelWinningNumber(channelLotteryKey, channel, new Date(windowStart), new Date(windowEnd), new Date(endTime), usedResultTimes);
                if (winner) {
                    console.log(`[AutoPublish] Ganador encontrado: ${winner.number} (lottery: ${winner.lottery}, time: ${winner.time})`);
                    const ok = await processWinningNumber(session.id, winner.number, null, winner.photo || null);
                    if (ok && winner.time) usedResultTimes.add(winner.time.getTime());
                    console.log(`[AutoPublish] ${ok ? '✅ Publicado' : '❌ Falló publicación'}: ${session.lottery} ${session.time_slot} (${session.date}) número ${winner.number}`);
                } else {
                    console.warn(`[AutoPublish] ⚠️ No se encontró ganador para ${session.lottery} ${session.time_slot} en @${channel} dentro de la ventana.`);
                }
                continue;
            }

            console.warn(`[AutoPublish] Ventana agotada para ${session.lottery} ${session.time_slot} — evaluando notificación al admin.`);

            // Re-verificar el flag justo antes de notificar: si la publicación
            // automática está desactivada, no se intentó publicar y no corresponde
            // avisar fallo al admin (ni registrar el fallo).
            const { data: enabledNow } = await supabase
                .from('app_config')
                .select('value')
                .eq('key', 'auto_publish_enabled')
                .maybeSingle();
            if ((enabledNow?.value || 'false') !== 'true') {
                console.log(`[AutoPublish] Desactivada: omitiendo aviso de fallo para ${session.lottery} ${session.time_slot}.`);
                continue;
            }

            let failures = {};
            try {
                if (configMap.auto_publish_failures) failures = JSON.parse(configMap.auto_publish_failures);
            } catch (e) { console.warn('[AutoPublish] auto_publish_failures inválido:', e.message); }

            const failureKey = `${session.lottery}|${session.time_slot}|${session.date}`;
            if (failures[failureKey]) {
                console.log(`[AutoPublish] Fallo ya notificado anteriormente para ${failureKey}, saltando.`);
                continue;
            }

            failures[failureKey] = true;
            const { error: upsertError } = await supabase
                .from('app_config')
                .upsert({ key: 'auto_publish_failures', value: JSON.stringify(failures) }, { onConflict: 'key' });
            if (upsertError) console.warn('[AutoPublish] Error guardando auto_publish_failures:', upsertError.message);

            for (const adminId of ADMIN_IDS) {
                try {
                    await bot.telegram.sendMessage(adminId,
                        `⚠️ <b>Publicación automática fallida</b>\n\n` +
                        `🎰 <b>${session.lottery}</b> - ${session.time_slot}\n` +
                        `📅 Fecha: ${session.date}\n\n` +
                        `No se encontró el número ganador en @${channel} durante la ventana de ${windowCfg.min}-${windowCfg.max} min tras el cierre.\n` +
                        `Publícalo manualmente desde el panel del superadmin.`,
                        { parse_mode: 'HTML' }
                    );
                } catch (e) {
                    console.warn(`[AutoPublish] Error notificando al admin ${adminId}:`, e.message);
                }
            }
        }
    } catch (e) {
        console.error('[AutoPublish] Error en el motor:', e?.message || e);
    }
}
// ========== END PUBLICACIÓN AUTOMÁTICA ==========

// ========== SISTEMA DE SOPORTE ==========
// Etiqueta del botón de silenciar/desilenciar según el estado actual del usuario.
function supportMuteLabel(muted) {
    return muted ? '🔊 Desilenciar' : '🔇 Silenciar';
}

// Calcula los destinatarios de una notificación de soporte:
// - Subadmin remitente (tiene rol pero no es superadmin) → solo superadmins (ADMIN_IDS).
// - Usuario normal remitente → superadmins + subadmins (aprobadores de retiro/depósito y gestores de horario).
// - Nunca se notifica al propio remitente.
// - Nunca se notifica a personal baneado (is_banned).
async function getSupportNotifyIds(senderUid) {
    await ensureBotRolesCache();
    const isSubadmin = hasAnyRole(senderUid) && !isAdmin(senderUid);
    const candidates = isSubadmin
        ? [...ADMIN_IDS]
        : [...ADMIN_IDS, ...botRolesCache.withdrawApprovers, ...botRolesCache.depositApprovers, ...botRolesCache.scheduleManagers];
    const ids = [...new Set(candidates.map(Number))].filter(id => id !== Number(senderUid));
    if (ids.length === 0) return ids;
    let banned = new Set();
    try {
        const { data } = await supabase
            .from('users')
            .select('telegram_id, is_banned')
            .in('telegram_id', ids);
        banned = new Set((data || []).filter(u => u.is_banned).map(u => Number(u.telegram_id)));
    } catch (e) {
        console.warn('Error verificando baneos de destinatarios de soporte:', e?.message || e);
    }
    return ids.filter(id => !banned.has(id));
}

// Teclado de las notificaciones de soporte: el botón de Responder (solo si el
// mensaje aún no fue respondido, conservando su message_id) y/o el botón de
// silenciar/desilenciar con la etiqueta del estado actual.
function buildSupportKeyboard(targetUid, { muted, showReply, userMsgId } = {}) {
    const muteBtn = Markup.button.callback(supportMuteLabel(muted), `support_mute_${targetUid}`);
    const rows = [];
    if (showReply) {
        const replyCb = userMsgId != null ? `support_reply_${targetUid}_${userMsgId}` : `support_reply_${targetUid}`;
        rows.push([muteBtn, Markup.button.callback('📩 Responder', replyCb)]);
    } else {
        rows.push([muteBtn]);
    }
    return Markup.inlineKeyboard(rows).reply_markup;
}

// Edita SOLO el teclado inline de una notificación de soporte. Telegraf exige el
// markup directo como 4º argumento de editMessageReplyMarkup; pasarlo envuelto en
// { reply_markup: ... } produce un 400 de Telegram y la edición se pierde en silencio.
async function editSupportKeyboard(chatId, msgId, keyboard) {
    try {
        await bot.telegram.editMessageReplyMarkup(chatId, msgId, undefined, keyboard);
    } catch (e) {
        console.warn(`Error editando teclado de soporte (chat ${chatId}, msg ${msgId}):`, e?.message || e);
    }
}

// Pie de una notificación de soporte YA RESPONDIDA: texto pequeño (monoespaciado
// vía <code>) con la marca ✔ Respondido. Telegram no soporta colores reales ni
// alineación a la derecha en el cuerpo del mensaje; la fila de espacios guía
// empuja la etiqueta hacia el extremo derecho de la `burbuja`, imitando el
// sello en la esquina inferior derecha.
const SUPPORT_RESPONDIDO_SPACER = ' '.repeat(40);

// Edita el TEXTO de una notificación de soporte ya respondida: conserva el HTML
// original y añade al pie la marca "✔ Respondido" en el extremo derecho,
// dejando únicamente el botón de silenciar/desilenciar. Si se perdió el cuerpo
// original registrado (ej. el bot reinició y los Map quedaron vacíos), cae a
// editar solo el teclado como comportamiento anterior.
async function editSupportNotifAnswered(adminId, notifMsgId, targetUid, targetUserMsgId, muted) {
    const userMsgMap = supportUserMessages.get(targetUid);
    const entry = targetUserMsgId != null ? userMsgMap?.get(targetUserMsgId) : null;
    const keyboard = buildSupportKeyboard(targetUid, { muted, showReply: false });
    if (entry?.body) {
        try {
            await bot.telegram.editMessageText(adminId, notifMsgId, undefined,
                `${entry.body}\n\n${SUPPORT_RESPONDIDO_SPACER}<code>✔ Respondido</code>`,
                {
                    parse_mode: 'HTML',
                    reply_markup: keyboard
                }
            );
            return;
        } catch (e) {
            console.warn(`Error editando texto de soporte (chat ${adminId}, msg ${notifMsgId}):`, e?.message || e);
        }
    }
    await editSupportKeyboard(adminId, notifMsgId, keyboard);
}

async function getSupportMuted(uid) {
    try {
        const { data } = await supabase
            .from('users')
            .select('support_muted')
            .eq('telegram_id', uid)
            .maybeSingle();
        return !!data?.support_muted;
    } catch (e) {
        console.warn('Error leyendo support_muted:', e?.message || e);
        return false;
    }
}

// Cachea si la columna users.support_muted_at está disponible para no reintentar
// en cada operación si la migración aún no se ha aplicado.
let supportMutedAtColumn = true;

// PostgREST devuelve code 42703 (undefined_column) cuando el campo no existe.
function isMissingColumnError(error, column) {
    if (!error) return false;
    if (String(error.code || '') === '42703') return true;
    const msg = String(error.message || '').toLowerCase();
    return msg.includes(String(column).toLowerCase()) && msg.includes('does not exist');
}

// Aplica el estado de silencio del soporte y registra la fecha/hora del último
// silencio en `support_muted_at` (se limpia al desilenciar, igual que banned_at).
// Si la columna no existe, reintenta sin ella para que el silencio siga funcionando.
async function setSupportMute(uid, muted) {
    const now = new Date().toISOString();
    const basePatch = { support_muted: muted, updated_at: now };

    const applyPatch = async (patch) => {
        const { data, error } = await supabase
            .from('users')
            .update(patch)
            .eq('telegram_id', uid)
            .select();
        return { data, error };
    };

    if (supportMutedAtColumn) {
        const first = await applyPatch({ ...basePatch, support_muted_at: muted ? now : null });
        if (!first.error) {
            return { success: true, data: first.data, withTimestamp: true };
        }
        if (!isMissingColumnError(first.error, 'support_muted_at')) {
            return { success: false, error: first.error };
        }
        supportMutedAtColumn = false;
        console.warn('users.support_muted_at no existe: el silencio se guardará sin fecha. Ejecuta: ALTER TABLE users ADD COLUMN support_muted_at timestamptz;');
    }

    const fallback = await applyPatch(basePatch);
    if (fallback.error) {
        return { success: false, error: fallback.error };
    }
    return { success: true, data: fallback.data, withTimestamp: false };
}

// Actualiza en TIEMPO REAL los botones de TODAS las notificaciones de soporte
// del usuario (respondidas o no) en todos los admins, reflejando el estado de
// mute actual. Los mensajes sin responder conservan el botón Responder; los ya
// respondidos solo muestran el botón silenciar/desilenciar. Con `skip` se evita
// re-editar el mensaje que ya se editó.
async function cascadeSupportMuteUi(targetUid, muted, skip) {
    const activeMap = supportNotifyMessageIds.get(targetUid);
    if (activeMap) {
        for (const [userMsgId, adminNotifyMap] of activeMap) {
            for (const [adminId, notifMsgId] of adminNotifyMap) {
                if (skip && adminId === skip.adminId && notifMsgId === skip.notifMsgId) continue;
                await editSupportKeyboard(adminId, notifMsgId, buildSupportKeyboard(targetUid, { muted, showReply: true, userMsgId }));
            }
        }
    }
    const answeredMap = supportAnsweredMessageIds.get(targetUid);
    if (answeredMap) {
        for (const adminNotifyMap of answeredMap.values()) {
            for (const [adminId, notifMsgId] of adminNotifyMap) {
                if (skip && adminId === skip.adminId && notifMsgId === skip.notifMsgId) continue;
                await editSupportKeyboard(adminId, notifMsgId, buildSupportKeyboard(targetUid, { muted, showReply: false }));
            }
        }
    }
}

// Acción para que un admin responda a un usuario
bot.action(/support_reply_(\d+)(?:_(\d+))?/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !hasAnyRole(ctx.from.id)) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    const userId = parseInt(ctx.match[1]);
    const messageId = ctx.match[2] ? parseInt(ctx.match[2]) : null;
    ctx.session.supportReplyTo = userId;
    if (messageId) ctx.session.supportReplyMessageId = messageId;
    await ctx.reply(`✏️ Escribe ahora tu respuesta para el usuario. Se enviará cuando termines.`);
    await ctx.answerCbQuery();
});

// Acción para silenciar/desilenciar a un usuario del soporte
bot.action(/support_mute_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !hasAnyRole(ctx.from.id)) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    const targetUid = parseInt(ctx.match[1]);
    const { data: targetUser } = await supabase
        .from('users')
        .select('support_muted')
        .eq('telegram_id', targetUid)
        .maybeSingle();
    const currentlyMuted = !!targetUser?.support_muted;
    const newMuted = !currentlyMuted;
    const muteResult = await setSupportMute(targetUid, newMuted);
    if (!muteResult.success) {
        console.error(`Error cambiando mute de soporte a ${targetUid}:`, muteResult.error?.message || muteResult.error);
        await ctx.answerCbQuery('❌ No se pudo cambiar el silencio', { show_alert: true });
        return;
    }
    try {
        await bot.telegram.sendMessage(targetUid,
            newMuted ? '⛔ Sin acceso al soporte.' : '✅ Con acceso al soporte.');
    } catch (e) {
        console.warn(`Error notificando mute a ${targetUid}:`, e.message);
    }
    // Determinar si el mensaje pulsado aún no fue respondido (conserva el botón
    // Responder), buscando el message_id del callback entre las notificaciones
    // vigentes de este usuario.
    const clickedAdminId = ctx.from.id;
    const clickedNotifMsgId = ctx.callbackQuery?.message?.message_id;
    let clickedUserMsgId = null;
    const activeMap = supportNotifyMessageIds.get(targetUid);
    if (activeMap && clickedNotifMsgId) {
        for (const [userMsgId, adminNotifyMap] of activeMap) {
            if (adminNotifyMap.get(clickedAdminId) === clickedNotifMsgId) {
                clickedUserMsgId = userMsgId;
                break;
            }
        }
    }
    const clickedUnanswered = clickedUserMsgId != null;
    await editSupportKeyboard(ctx.chat?.id, clickedNotifMsgId, buildSupportKeyboard(targetUid, { muted: newMuted, showReply: clickedUnanswered, userMsgId: clickedUserMsgId }));
    // Refrescar el estado del botón en TIEMPO REAL para los demás admins
    await cascadeSupportMuteUi(targetUid, newMuted, { adminId: clickedAdminId, notifMsgId: clickedNotifMsgId });
    await ctx.answerCbQuery(newMuted ? '🔇 Silenciado' : '🔊 Desilenciado');
});

function hasActiveAdminFlow(session) {
    return !!(
        session.adminAction ||
        session.editMethodId ||
        session.priceStep ||
        session.minStep ||
        session.winningSessionId ||
        session.supportReplyTo ||
        session.awaitingDepositAmount ||
        session.awaitingDepositPhoto ||
        session.awaitingWithdrawAmount ||
        session.awaitingWithdrawWallet ||
        session.awaitingWithdrawNetwork ||
        session.awaitingWithdrawAccountCard ||
        session.awaitingWithdrawAccountMobile ||
        session.awaitingTransferTarget ||
        session.awaitingTransferAmount
        // Agrega cualquier otra key que uses para flujos administrativos
    );
}

// ========== DETECCIÓN INMEDIATA DE BLOQUEO/DESBLOQUEO ==========
// Telegram notifica vía my_chat_member cuando un usuario bloquea (kicked) o
// desbloquea (member) al bot. Con long-polling este evento llega por getUpdates,
// así que lo capturamos en tiempo real sin depender de broadcasts fallidos.
bot.on('my_chat_member', async (ctx) => {
    try {
        const tgId = ctx.myChatMember?.chat?.id;
        const status = ctx.myChatMember?.new_chat_member?.status;
        if (!tgId) return;

        if (status === 'kicked') {
            await recordBotBlock(tgId);
        } else if (status === 'member') {
            // Desbloqueo (old_chat_member kicked → member): usuario que había
            // bloqueado el bot vuelve a entrar. El reingreso tras una eliminación
            // por admin (deleted_users.restored_at) se registra SOLO cuando toca
            // /start, no aquí: hasta ese momento la webapp sigue bloqueada.
            await supabase
                .from('users')
                .update({ blocked_at: null })
                .eq('telegram_id', tgId);
        }
    } catch (e) {
        console.warn(`[MyChatMember] Error procesando evento de ${ctx.myChatMember?.chat?.id}:`, e?.message);
    }
});

// ========== MANEJADOR DE TEXTO PRINCIPAL ==========
bot.on(message('text'), async (ctx) => {
    const uid = ctx.from.id;
    const text = ctx.message.text.trim();
    const session = ctx.session;
    const user = ctx.dbUser;

    if (user?.is_banned) {
        const bannedButtonTexts = ['🎲 Jugar', '💰 Mi dinero', '📋 Mis jugadas', '👥 Referidos', '❓ Ayuda y Soporte', '🌐 Abrir Web-App', '🔧 Admin', '❌ Cancelar'];
        if (text.startsWith('/') || bannedButtonTexts.includes(text)) {
            await ctx.reply('🚫 Tu cuenta ha sido baneada.');
            return;
        }
        if (!!user?.support_muted) {
            await ctx.reply('⛔ Sin acceso al soporte.');
            return;
        }
        const supportNotifyIds = new Set(await getSupportNotifyIds(uid));
        if (!supportUserMessages.has(uid)) supportUserMessages.set(uid, new Map());
        const notifBody = `📩 <b>Mensaje de soporte de</b> ${escapeHTML(ctx.from.first_name || 'Usuario')} (${uid}) <b>[BANEADO]</b>:\n\n${escapeHTML(text)}`;
        supportUserMessages.get(uid).set(ctx.message.message_id, { text, firstName: ctx.from.first_name, body: notifBody });
        for (const adminId of supportNotifyIds) {
            try {
                const sent = await bot.telegram.sendMessage(adminId, notifBody,
                    {
                        parse_mode: 'HTML',
                        reply_markup: buildSupportKeyboard(uid, { muted: false, showReply: true, userMsgId: ctx.message.message_id })
                    }
                );
                if (sent?.message_id) {
                    if (!supportNotifyMessageIds.has(uid)) supportNotifyMessageIds.set(uid, new Map());
                    if (!supportNotifyMessageIds.get(uid).has(ctx.message.message_id)) supportNotifyMessageIds.get(uid).set(ctx.message.message_id, new Map());
                    supportNotifyMessageIds.get(uid).get(ctx.message.message_id).set(adminId, sent.message_id);
                }
            } catch (e) {
                console.warn(`Error enviando soporte a admin ${adminId}:`, e.message);
            }
        }
        await ctx.reply('✅ Tu mensaje ha sido enviado al equipo de soporte. Te responderemos a la brevedad.');
        supportReplyMessageIds.set(uid, ctx.message.message_id);
        return;
    }

    const normalizedText = text.toLowerCase();
    if (normalizedText === 'cancelar' || normalizedText === '/cancel' || normalizedText === '❌ cancelar') {
        const cleared = clearPendingFlow(session || {});
        if (cleared) {
            await ctx.reply('✅ Operación cancelada. Ya puedes realizar otra acción.', getMainKeyboard(ctx));
        } else {
            await ctx.reply('ℹ️ No hay ninguna operación en curso para cancelar.', getMainKeyboard(ctx));
        }
        return;
    }

    // 1. Verificar si es un admin respondiendo a un usuario
    if ((isAdmin(uid) || hasAnyRole(uid)) && session.supportReplyTo) {
        const targetUserId = session.supportReplyTo;
        try {
            const replyOpts = { parse_mode: 'HTML' };
            if (isAdmin(uid)) replyOpts.protect_content = true;
            const targetMsgId = session.supportReplyMessageId || supportReplyMessageIds.get(targetUserId);
            if (targetMsgId) replyOpts.reply_to_message_id = targetMsgId;
            await bot.telegram.sendMessage(targetUserId,
                `📨 <b>Respuesta de soporte:</b>\n\n${escapeHTML(text)}`,
                replyOpts
            );
            await ctx.reply('✅ Respuesta enviada al usuario.');
        } catch (e) {
            await ctx.reply('❌ No se pudo enviar la respuesta. El usuario podría haber bloqueado el bot.');
        }
        // Eliminar el botón Responder del mensaje reenviado (conservando el
        // botón silenciar/desilenciar con la etiqueta del estado actual), y
        // registrar el mensaje como respondido para poder refrescar su botón
        // de silenciar en tiempo real si otro admin hace mute/desilence. Solo
        // se toca la notificación del mensaje realmente respondido; si la
        // referencia no está vigente (ej. el bot reinició y los Map perdieron
        // el estado), no se edita nada para no alterar otras notificaciones.
        const muted = await getSupportMuted(targetUserId);
        const targetUserMsgId = session.supportReplyMessageId;
        const userNotifyMap = supportNotifyMessageIds.get(targetUserId);
        if (targetUserMsgId != null && userNotifyMap) {
            const adminNotifyMap = userNotifyMap.get(targetUserMsgId);
            if (adminNotifyMap) {
                if (!supportAnsweredMessageIds.has(targetUserId)) supportAnsweredMessageIds.set(targetUserId, new Map());
                const answeredUserMap = supportAnsweredMessageIds.get(targetUserId);
                if (!answeredUserMap.has(targetUserMsgId)) answeredUserMap.set(targetUserMsgId, new Map());
                const answeredAdminMap = answeredUserMap.get(targetUserMsgId);
                for (const [adminId, msgId] of adminNotifyMap) {
                    answeredAdminMap.set(adminId, msgId);
                    await editSupportNotifAnswered(adminId, msgId, targetUserId, targetUserMsgId, muted);
                }
                userNotifyMap.delete(targetUserMsgId);
                if (userNotifyMap.size === 0) supportNotifyMessageIds.delete(targetUserId);
            }
        }
        // Si quien responde es un subadmin (no está en ADMIN_IDS), reenviar al superadmin
        if (!isAdmin(uid)) {
            // Con @ se muestra el @; si no tiene, se muestra su nombre y su ID
            // entre paréntesis (que nunca cambia), para poder identificarlo.
            const responderName = ctx.from.username
                ? `@${escapeHTML(ctx.from.username)}`
                : `${escapeHTML(ctx.from.first_name || 'Admin')} (${ctx.from.id})`;
            const userMsgMap = supportUserMessages.get(targetUserId);
            let userMsg = userMsgMap?.get(session.supportReplyMessageId);
            // Fallback: si no hay messageId, usar el último mensaje del usuario
            if (!userMsg && userMsgMap) {
                const lastEntry = [...userMsgMap.entries()].pop();
                userMsg = lastEntry?.[1];
            }
            const originalText = userMsg?.text || '';
            const originalName = userMsg?.firstName || 'Usuario';
            let targetBanned = false;
            try {
                const { data } = await supabase
                    .from('users')
                    .select('is_banned')
                    .eq('telegram_id', targetUserId)
                    .maybeSingle();
                targetBanned = !!data?.is_banned;
            } catch (e) {
                console.warn('Error verificando baneo de usuario objetivo:', e?.message || e);
            }
            const bannedTag = targetBanned ? ' <b>[BANEADO]</b>' : '';
            for (const adminId of ADMIN_IDS) {
                try {
                    await bot.telegram.sendMessage(adminId,
                        `✉️ <b>Respuesta de ${responderName}</b>\n\n📩 <b>Mensaje original de</b> ${escapeHTML(originalName)} (${targetUserId})${bannedTag}:\n${escapeHTML(originalText)}\n\n━━━━━━━━━━━━━━━\n📨 ${escapeHTML(text)}`,
                        { parse_mode: 'HTML' }
                    );
                } catch (e) {
                    console.warn(`Error reenviando respuesta a superadmin ${adminId}:`, e.message);
                }
            }
        }
        supportReplyMessageIds.delete(targetUserId);
        const userMsgMap2 = supportUserMessages.get(targetUserId);
        if (userMsgMap2) {
            if (session.supportReplyMessageId && userMsgMap2.has(session.supportReplyMessageId)) {
                userMsgMap2.delete(session.supportReplyMessageId);
                if (userMsgMap2.size === 0) supportUserMessages.delete(targetUserId);
            } else {
                supportUserMessages.delete(targetUserId);
            }
        }
        delete session.supportReplyTo;
        delete session.supportReplyMessageId;
        return;
    }

    // 2. Verificar si es un botón del menú principal
    const mainButtons = ['🎲 Jugar', '💰 Mi dinero', '📋 Mis jugadas', '👥 Referidos', '❓ Ayuda y Soporte', '🌐 Abrir Web-App', '🔧 Admin'];
    if (mainButtons.includes(text)) {
        if (text === '🎲 Jugar') {
            await safeEdit(ctx, '🎲 Por favor, selecciona una lotería para comenzar a jugar:', playLotteryKbd());
            return;
        } else if (text === '💰 Mi dinero') {
            const user = ctx.dbUser;
            const rate = await getExchangeRateUSD();
            const cup = parseFloat(user.cup) || 0;
            const usd = parseFloat(user.usd) || 0;
            const bonusCup = parseFloat(user.bonus_cup) || 0;
            const cupToUsd = (cup / rate).toFixed(2);
            const usdToCup = (usd * rate).toFixed(2);

            let text = `💰 <b>Tu saldo actual es:</b>\n\n` +
                `🇨🇺 <b>CUP:</b> ${cup.toFixed(2)} (principal)\n` +
                `💵 <b>USD:</b> ${usd.toFixed(2)} (aprox. ${usdToCup} CUP)\n`;
                if (bonusCup > 0) {
                text += `🎁 <b>Bono (no transferible ni retirable):</b> ${bonusCup.toFixed(2)} CUP\n`;
                }
                text += `\n¿Qué deseas hacer?`;
            await safeEdit(ctx, text, myMoneyKbd());
            return;
        } else if (text === '📋 Mis jugadas') {
            const uid = ctx.from.id;
            const { data: bets } = await supabase
                .from('bets')
                .select('*')
                .eq('user_id', uid)
                .order('placed_at', { ascending: false })
                .limit(5);

            if (!bets || bets.length === 0) {
                await safeEdit(ctx,
                    '📭 Aún no has realizado ninguna jugada. ¡Anímate a participar! 🎲\n\n' +
                    'Selecciona "🎲 Jugar" en el menú para empezar.',
                    getMainKeyboard(ctx)
                );
            } else {
                const text = await buildLastBetsText(bets);
                await safeEdit(ctx, text, getMainKeyboard(ctx));
            }
            return;
        } else if (text === '👥 Referidos') {
            const uid = ctx.from.id;
            const botInfo = await ctx.telegram.getMe();
            const link = `https://t.me/${botInfo.username}?start=${uid}`;

            try {
                // Obtener lista de referidos (usuarios que tienen ref_by = uid)
                const { data: referidos, error: refError } = await supabase
                    .from('users')
                    .select('telegram_id, first_name, username')
                    .eq('ref_by', uid);

                if (refError) {
                    console.error('Error al obtener referidos:', refError);
                    await ctx.reply('❌ Ocurrió un error al consultar tus referidos. Intenta más tarde.');
                    return;
                }

                const totalReferidos = referidos?.length || 0;
                let totalAportadoCUP = 0;
                let referidosList = '';
                const referralRate = await getReferralCommissionRate();

                if (totalReferidos > 0) {
                    // Consultar comisiones generadas por referidos (datos reales ya acreditados)
                    const { data: comisiones, error: comError } = await supabase
                        .from('bets')
                        .select('user_id, commission_amount, commission_currency')
                        .eq('referrer_id', uid)
                        .gt('commission_amount', 0);

                    if (comError) {
                        console.error('Error al obtener comisiones:', comError);
                        // Continuamos con la lista, pero sin montos
                    }

                    // Mapa para acumular aporte por cada referido
                    const aportePorUsuario = new Map(); // key: telegram_id, value: { totalCUP, nombre }

                    // Inicializar con todos los referidos (incluso los que aún no han generado comisión)
                    for (const ref of referidos) {
                        const nombreMostrar = ref.username ? `@${ref.username}` : (ref.first_name || `ID ${ref.telegram_id}`);
                        aportePorUsuario.set(ref.telegram_id, { totalCUP: 0, nombre: nombreMostrar });
                    }

                    // Procesar comisiones
                    if (comisiones && comisiones.length > 0) {
                        const tasaUSD = await getExchangeRateUSD();
                        for (const com of comisiones) {
                            const userId = com.user_id;
                            const amount = parseFloat(com.commission_amount) || 0;
                            const currency = com.commission_currency;
                            let amountCUP = 0;
                            if (currency === 'USD') {
                                amountCUP = amount * tasaUSD;
                            } else { // CUP
                                amountCUP = amount;
                            }
                            const entry = aportePorUsuario.get(userId);
                            if (entry) {
                                entry.totalCUP += amountCUP;
                            }
                        }
                    }

                    // Convertir a array, ordenar por mayor aporte y limitar a 30
                    const listado = Array.from(aportePorUsuario.entries())
                        .map(([id, data]) => ({ id, nombre: data.nombre, totalCUP: data.totalCUP }))
                        .sort((a, b) => b.totalCUP - a.totalCUP);

                    const maxItems = 30;
                    const itemsToShow = listado.slice(0, maxItems);
                    for (const item of itemsToShow) {
                        referidosList += `• ${escapeHTML(item.nombre)} 👉 ${item.totalCUP.toFixed(2)} CUP\n`;
                        totalAportadoCUP += item.totalCUP;
                    }
                    if (listado.length > maxItems) {
                        referidosList += `… y ${listado.length - maxItems} más.`;
                    }
                }

                // Construir mensaje final
                let mensaje = `💸 <b>¡GANA DINERO EXTRA INVITANDO AMIGOS! 💰</b>\n\n` +
                    `🎯 <b>¿Cómo funciona?</b>\n` +
                    `1️⃣ Comparte tu enlace personal con amigos\n` +
                    `2️⃣ Cuando se registren y jueguen, tú ganas una comisión\n` +
                    `3️⃣ Recibirás un ${formatReferralPercent(referralRate)}% del monto de CADA apuesta que realicen\n` +
                    `4️⃣ ¡Es automático y para siempre! 🔄\n\n` +
                    `🔥 Sin límites, sin topes, sin esfuerzo.\n\n` +
                    `📲 <b>Tu enlace mágico:</b> 👇\n` +
                    `<code>${escapeHTML(link)}</code>\n\n` +
                    `📊 <b>Tus estadísticas:</b>\n` +
                    `👥 Referidos registrados: ${totalReferidos}\n`;

                if (totalReferidos > 0) {
                    mensaje += `💰 <b>Total aportado por tus referidos:</b> ${totalAportadoCUP.toFixed(2)} CUP\n\n`;
                    mensaje += `📋 <b>Lista de referidos y su aporte:</b>\n${referidosList}`;
                } else {
                    mensaje += `\nAún no tienes referidos. ¡Comparte tu enlace y empieza a ganar!`;
                }

                await safeEdit(ctx, mensaje, getMainKeyboard(ctx));
            } catch (error) {
                console.error('Error en sección Referidos:', error);
                await ctx.reply('❌ Ocurrió un error inesperado. Por favor, intenta más tarde.');
            }
            return;
        } else if (text === '❓ Ayuda y Soporte') {
            await safeEdit(ctx,
                '📩 <b>¿Necesitas ayuda?</b>\n\n' +
                'Puedes escribirnos directamente en este chat. Nuestro equipo de soporte te responderá a la mayor brevedad.\n\n',
                Markup.inlineKeyboard([[Markup.button.callback('◀ Volver al inicio', 'main')]])
            );
            return;
        } else if (text === '🌐 Abrir Web-App') {
            const webAppButton = Markup.inlineKeyboard([
                Markup.button.webApp('🚀 Abrir Web-App', `${WEBAPP_URL}/app.html`)
            ]);
            await ctx.reply('Haz clic en el botón para acceder a nuestra plataforma web interactiva:', webAppButton);
            return;
        } else if (text === '🔧 Admin' && (isAdmin(uid) || hasAnyRole(uid))) {
            if (isAdmin(uid)) {
                await safeEdit(ctx, '🔧 <b>Panel de administración</b>\nSelecciona una opción:', adminPanelKbd());
            } else {
                await safeEdit(ctx, '🔧 <b>Panel de administración</b>\nSelecciona una opción:', subadminPanelKbd(uid));
            }
            return;
        } else if (text === '📢 Difusión' && (isAdmin(uid) || hasAnyRole(uid))) {
            const cleared = clearPendingFlow(session || {});
            if (cleared) {
                await ctx.reply('✅ Flujo de administración cancelado. Ya puedes enviar mensajes de difusión.', getMainKeyboard(ctx));
            } else {
                await ctx.reply('ℹ️ No hay ningún flujo activo. Ya puedes enviar mensajes de difusión.', getMainKeyboard(ctx));
            }
            return;
        }
        
    }

    // 3. Manejo de flujos existentes (apuestas, depósitos, etc.)
    // --- Admin: añadir método depósito ---
    if (isAdmin(uid) && session.adminAction === 'add_dep') {
        if (session.adminStep === 1) {
            session.adminTempName = text;
            session.adminStep = 2;
            await ctx.reply('Paso 2/4: Ahora envía la <b>moneda</b> del método (CUP, USD, USDT, TRX, MLC):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 2) {
            const currency = text.toUpperCase();
            if (!['CUP','USD','USDT','TRX','MLC'].includes(currency)) {
                await ctx.reply('❌ Moneda no válida. Debe ser CUP, USD, USDT, TRX o MLC.');
                return;
            }
            session.adminTempCurrency = currency;
            session.adminStep = 3;
            await ctx.reply('Paso 3/4: Ahora envía el <b>dato principal</b> (número de cuenta, dirección wallet, etc.):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 3) {
            session.adminTempCard = text;
            session.adminStep = 4;
            await ctx.reply('Paso 4/4: Finalmente, envía el <b>dato de confirmación / red sugerida</b> (para cripto, la red; para otros, número a confirmar):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 4) {
            const { data, error } = await supabase
                .from('deposit_methods')
                .insert({
                    name: session.adminTempName,
                    currency: session.adminTempCurrency,
                    card: session.adminTempCard,
                    confirm: text
                })
                .select()
                .single();
            if (error) await ctx.reply(`❌ Error al añadir: ${error.message}`);
            else await ctx.reply(`✅ Método de depósito <b>${escapeHTML(session.adminTempName)}</b> (${session.adminTempCurrency}) añadido correctamente con ID ${data.id}.`, { parse_mode: 'HTML' });
            delete session.adminAction;
            await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
            return;
        }
    }

    // --- Admin: añadir método retiro ---
    if (isAdmin(uid) && session.adminAction === 'add_wit') {
        if (session.adminStep === 1) {
            session.adminTempName = text;
            session.adminStep = 2;
            await ctx.reply('Paso 2/4: Ahora envía la <b>moneda</b> del método (CUP, USD, USDT, TRX, MLC):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 2) {
            const currency = text.toUpperCase();
            if (!['CUP','USD','USDT','TRX','MLC'].includes(currency)) {
                await ctx.reply('❌ Moneda no válida. Debe ser CUP, USD, USDT, TRX o MLC.');
                return;
            }
            session.adminTempCurrency = currency;
            session.adminStep = 3;
            await ctx.reply('Paso 3/4: Ahora envía el <b>dato principal</b> (instrucciones, número de cuenta, etc.):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 3) {
            session.adminTempCard = text;
            session.adminStep = 4;
            await ctx.reply('Paso 4/4: Finalmente, envía el <b>dato de confirmación / red sugerida</b> (para cripto, la red; para otros, número a confirmar):', { parse_mode: 'HTML' });
            return;
        } else if (session.adminStep === 4) {
            const { data, error } = await supabase
                .from('withdraw_methods')
                .insert({
                    name: session.adminTempName,
                    currency: session.adminTempCurrency,
                    card: session.adminTempCard,
                    confirm: text
                })
                .select()
                .single();
            if (error) await ctx.reply(`❌ Error al añadir: ${error.message}`);
            else await ctx.reply(`✅ Método de retiro <b>${escapeHTML(session.adminTempName)}</b> (${session.adminTempCurrency}) añadido correctamente con ID ${data.id}.`, { parse_mode: 'HTML' });
            delete session.adminAction;
            await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
            return;
        }
    }

    // --- Admin: editar método (awaiting_value) ---
    if (isAdmin(uid) && session.adminAction === 'edit_method' && session.editStep === 'awaiting_value') {
        const newValue = text;
        const methodId = session.editMethodId;
        const field = session.editField;
        const type = session.editMethodType;
        const table = type === 'deposit' ? 'deposit_methods' : 'withdraw_methods';

        let updateValue;
        if (field === 'min_amount' || field === 'max_amount') {
            const num = parseFloat(newValue);
            if (isNaN(num) || num < 0) {
                await ctx.reply('❌ Valor inválido. Debe ser un número positivo o 0.');
                return;
            }
            updateValue = num === 0 ? null : num;
        } else {
            updateValue = newValue;
        }

        const updateData = {};
        updateData[field] = updateValue;

        const { error } = await supabase.from(table).update(updateData).eq('id', methodId);
        if (error) {
            await ctx.reply(`❌ Error al actualizar: ${error.message}`);
        } else {
            await ctx.reply(`✅ Campo <b>${field}</b> actualizado correctamente.`, { parse_mode: 'HTML' });
        }
        delete session.adminAction;
        delete session.editMethodId;
        delete session.editMethodType;
        delete session.editStep;
        delete session.editField;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar tasa USD ---
    if (isAdmin(uid) && session.adminAction === 'set_rate_usd') {
        const rate = parseFloat(text.replace(',', '.'));
        if (isNaN(rate) || rate <= 0) {
            await ctx.reply('❌ Número inválido. Por favor, envía un número positivo (ej: 120).');
            return;
        }
        const current = await getExchangeRateUSD();
        if (current === rate) {
            await ctx.reply('❌ Esta tasa ya está registrada.');
            return;
        }
        await setExchangeRateUSD(rate);
        await ctx.reply(`✅ Tasa USD/CUP actualizada: 1 USD = ${rate} CUP`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar porcentaje de referidos ---
    if (isAdmin(uid) && session.adminAction === 'set_referral_rate') {
        const percent = parseFloat(text.replace(',', '.'));
        if (isNaN(percent) || percent < 0) {
            await ctx.reply('❌ Porcentaje inválido. Envía un número no negativo (ej: 5).');
            return;
        }
        const rate = percent / 100;
        // El valor guardado es la fracción (5% -> 0.05). Si no cambia, avisar y seguir esperando
        // el nuevo valor (no se borra session.adminAction, igual que las tasas de cambio).
        const current = await getReferralCommissionRate();
        if (Math.abs(current - rate) < 1e-9) {
            await ctx.reply('❌ Esta comisión ya está registrada.');
            return;
        }
        await supabase
            .from('app_config')
            .upsert({ key: 'referral_commission_rate', value: rate.toString() }, { onConflict: 'key' });
        const displayPercent = Number.isInteger(percent) ? percent.toString() : percent.toFixed(2);
        await ctx.reply(`✅ Comisión por referidos actualizada a: ${displayPercent}%`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar tasa MLC ---
    if (isAdmin(uid) && session.adminAction === 'set_rate_mlc') {
        const rate = parseFloat(text.replace(',', '.'));
        if (isNaN(rate) || rate <= 0) {
            await ctx.reply('❌ Número inválido. Por favor, envía un número positivo (ej: 120).');
            return;
        }
        const current = await getExchangeRateMLC();
        if (current === rate) {
            await ctx.reply('❌ Esta tasa ya está registrada.');
            return;
        }
        const result = await setExchangeRateMLC(rate);
        if (!result.ok) {
            await ctx.reply('❌ No se pudo actualizar la tasa MLC. Verifica que exista la columna rate_mlc en la tabla exchange_rate.');
            return;
        }
        await ctx.reply(`✅ Tasa MLC/CUP actualizada: 1 MLC = ${rate} CUP`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar tasa USDT ---
    if (isAdmin(uid) && session.adminAction === 'set_rate_usdt') {
        const rate = parseFloat(text.replace(',', '.'));
        if (isNaN(rate) || rate <= 0) {
            await ctx.reply('❌ Número inválido. Por favor, envía un número positivo (ej: 110).');
            return;
        }
        const current = await getExchangeRateUSDT();
        if (current === rate) {
            await ctx.reply('❌ Esta tasa ya está registrada.');
            return;
        }
        await setExchangeRateUSDT(rate);
        await ctx.reply(`✅ Tasa USDT/CUP actualizada: 1 USDT = ${rate} CUP`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar tasa TRX ---
    if (isAdmin(uid) && session.adminAction === 'set_rate_trx') {
        const rate = parseFloat(text.replace(',', '.'));
        if (isNaN(rate) || rate <= 0) {
            await ctx.reply('❌ Número inválido. Por favor, envía un número positivo (ej: 1.5).');
            return;
        }
        const current = await getExchangeRateTRX();
        if (current === rate) {
            await ctx.reply('❌ Esta tasa ya está registrada.');
            return;
        }
        await setExchangeRateTRX(rate);
        await ctx.reply(`✅ Tasa TRX/CUP actualizada: 1 TRX = ${rate} CUP`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar mínimo retiro ---
    if (isAdmin(uid) && session.adminAction === 'set_min_withdraw') {
        const value = parseFloat(text.replace(',', '.'));
        if (isNaN(value) || value <= 0) {
            await ctx.reply('❌ Número inválido. Envía un número positivo (ej: 2).');
            return;
        }
        await setMinWithdrawUSD(value);
        await ctx.reply(`✅ Mínimo de retiro actualizado a: ${value} USD (equivale a ${(value * await getExchangeRateUSD()).toFixed(2)} CUP)`, { parse_mode: 'HTML' });
        delete session.adminAction;
        await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        return;
    }

    // --- Admin: configurar precios (set_price) ---
    if (isAdmin(uid) && session.adminAction === 'set_price') {
        if (session.priceStep === 1) {
            const multiplier = parseFloat(text.replace(',', '.'));
            if (isNaN(multiplier) || multiplier < 0) {
                await ctx.reply('❌ Multiplicador inválido. Debe ser un número positivo.');
                return;
            }
            session.priceTempMultiplier = multiplier;
            session.priceStep = 2;
            await ctx.reply(
                `Paso 2/3: Ingresa el <b>monto mínimo en CUP</b> (0 = sin mínimo):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.priceStep === 2) {
            const minCup = parseFloat(text.replace(',', '.'));
            if (isNaN(minCup) || minCup < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.priceTempMinCup = minCup;
            session.priceStep = 3;
            await ctx.reply(
                `Paso 3/3: Ingresa el <b>monto mínimo en USD</b> (0 = sin mínimo):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.priceStep === 3) {
            const minUsd = parseFloat(text.replace(',', '.'));
            if (isNaN(minUsd) || minUsd < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.priceTempMinUsd = minUsd;
            session.priceStep = 4;
            await ctx.reply(
                `Paso 4/4: Ingresa el <b>monto máximo en CUP</b> (0 = sin límite):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.priceStep === 4) {
            const maxCup = parseFloat(text.replace(',', '.'));
            if (isNaN(maxCup) || maxCup < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.priceTempMaxCup = maxCup;
            session.priceStep = 5;
            await ctx.reply(
                `Paso 5/5: Ingresa el <b>monto máximo en USD</b> (0 = sin límite):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.priceStep === 5) {
            const maxUsd = parseFloat(text.replace(',', '.'));
            if (isNaN(maxUsd) || maxUsd < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            const betType = session.betType;
            await supabase
                .from('play_prices')
                .update({
                    payout_multiplier: session.priceTempMultiplier,
                    min_cup: session.priceTempMinCup,
                    min_usd: session.priceTempMinUsd,
                    max_cup: session.priceTempMaxCup === 0 ? null : session.priceTempMaxCup,
                    max_usd: maxUsd === 0 ? null : maxUsd,
                    updated_at: new Date()
                })
                .eq('bet_type', betType);
            await ctx.reply(
                `✅ Precios para <b>${betType}</b> actualizados:\n` +
                `🎁 Multiplicador: x${session.priceTempMultiplier}\n` +
                `📉 Mín: ${session.priceTempMinCup} CUP / ${session.priceTempMinUsd} USD\n` +
                `📈 Máx: ${session.priceTempMaxCup || '∞'} CUP / ${maxUsd || '∞'} USD`,
                { parse_mode: 'HTML' }
            );
            delete session.adminAction;
            delete session.priceStep;
            delete session.priceTempMultiplier;
            delete session.priceTempMinCup;
            delete session.priceTempMinUsd;
            delete session.priceTempMaxCup;
            delete session.betType;
            await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
            return;
        }
    }

    // --- Admin: configurar mínimos por jugada (set_min) ---
    if (isAdmin(uid) && session.adminAction === 'set_min') {
        if (session.minStep === 1) {
            const minCup = parseFloat(text.replace(',', '.'));
            if (isNaN(minCup) || minCup < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.minTempCup = minCup;
            session.minStep = 2;
            await ctx.reply(
                `Paso 2/4: Ingresa el <b>monto mínimo en USD</b> (0 = sin mínimo):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.minStep === 2) {
            const minUsd = parseFloat(text.replace(',', '.'));
            if (isNaN(minUsd) || minUsd < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.minTempUsd = minUsd;
            session.minStep = 3;
            await ctx.reply(
                `Paso 3/4: Ingresa el <b>monto máximo en CUP</b> (0 = sin límite):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.minStep === 3) {
            const maxCup = parseFloat(text.replace(',', '.'));
            if (isNaN(maxCup) || maxCup < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            session.maxTempCup = maxCup;
            session.minStep = 4;
            await ctx.reply(
                `Paso 4/4: Ingresa el <b>monto máximo en USD</b> (0 = sin límite):`,
                { parse_mode: 'HTML' }
            );
            return;
        } else if (session.minStep === 4) {
            const maxUsd = parseFloat(text.replace(',', '.'));
            if (isNaN(maxUsd) || maxUsd < 0) {
                await ctx.reply('❌ Monto inválido. Debe ser un número positivo o 0.');
                return;
            }
            const betType = session.betType;
            await supabase
                .from('play_prices')
                .update({
                    min_cup: session.minTempCup,
                    min_usd: session.minTempUsd,
                    max_cup: session.maxTempCup === 0 ? null : session.maxTempCup,
                    max_usd: maxUsd === 0 ? null : maxUsd,
                    updated_at: new Date()
                })
                .eq('bet_type', betType);
            await ctx.reply(
                `✅ Límites para <b>${betType}</b> actualizados:\n` +
                `📉 Mín: ${session.minTempCup} CUP / ${session.minTempUsd} USD\n` +
                `📈 Máx: ${session.maxTempCup || '∞'} CUP / ${maxUsd || '∞'} USD`,
                { parse_mode: 'HTML' }
            );
            delete session.adminAction;
            delete session.minStep;
            delete session.minTempCup;
            delete session.minTempUsd;
            delete session.maxTempCup;
            delete session.betType;
            await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
            return;
        }
    }

    // --- Admin: publicar número ganador ---
    if (isAdmin(uid) && session.adminAction === 'winning_numbers') {
        const sessionId = session.winningSessionId;
        const success = await processWinningNumber(sessionId, text, ctx);
        if (success) {
            delete session.adminAction;
            delete session.winningSessionId;
            await safeEdit(ctx, '🔧 <b>Panel de administración</b>', adminPanelKbd());
        }
        return;
    }

    // --- Flujo: depósito (awaitingDepositAmount) ---
    if (session.awaitingDepositAmount) {
        const amountText = text;
        const method = session.depositMethod;

        const parsed = parseAmountWithCurrency(amountText);
        if (!parsed) {
            await ctx.reply('❌ Formato inválido. Debes escribir el monto seguido de la moneda (ej: 500 CUP o 10 USDT, etc).', getMainKeyboard(ctx));
            return;
        }

        if (parsed.currency.toUpperCase() !== method.currency.toUpperCase()) {
            await ctx.reply(`❌ La moneda del monto solicitado no coincide con la del método. Por favor, envía el monto en ${method.currency}.`, getMainKeyboard(ctx));
            return;
        }

        const methodMinAmount = method.min_amount !== null && !Number.isNaN(parseFloat(method.min_amount)) ? parseFloat(method.min_amount) : null;
        const methodMaxAmount = method.max_amount !== null && !Number.isNaN(parseFloat(method.max_amount)) ? parseFloat(method.max_amount) : null;
        if (methodMinAmount !== null && parsed.amount < methodMinAmount) {
            await ctx.reply(
                `❌ El monto mínimo de depósito aceptado es ${methodMinAmount} ${parsed.currency}.`,
                getMainKeyboard(ctx)
            );
            return;
        }

        if (methodMaxAmount !== null && !Number.isNaN(methodMaxAmount) && parsed.amount > methodMaxAmount) {
            await ctx.reply(
                `❌ Monto máximo: ${methodMaxAmount} ${parsed.currency}.`,
                getMainKeyboard(ctx)
            );
            return;
        }

        // Guardamos el monto validado y pedimos la captura (mensaje simplificado según especificación)
        session.depositAmountText = amountText;
        session.depositParsed = parsed;
        delete session.awaitingDepositAmount;
        session.awaitingDepositPhoto = true;

        // Mensaje unificado para todos los métodos de depósito
        let header = `🧾 ${escapeHTML(method.name)}`;
        if (method.currency && method.currency.trim()) {
            header += ` \nMoneda: ${escapeHTML(method.currency)}`;
        }

        await safeEdit(ctx,
            `${header}\n\n\n📸 Ahora, por favor, envía una captura de pantalla de la transferencia que realizaste.\n(Asegúrate de que se vea claramente el monto, la moneda y, para cripto, el hash)`,
            null
        );

        return;
    }

    // --- Flujo: retiro (pasos intermedios) ---
    // Paso 1: tarjeta / dato inicial (awaitingWithdrawAccountCard)
    if (session.awaitingWithdrawAccountCard) {
        const card = text.trim();
        if (!card) {
            await ctx.reply('❌ El dato no puede estar vacío. Por favor, ingresa la tarjeta o dato solicitado.', getMainKeyboard(ctx));
            return;
        }

        const cardPattern = /^[\d\s\-_]+$/;
        if (!cardPattern.test(card)) {
            await ctx.reply('❌ Solo se permiten números, espacios, guiones (-) y guiones bajos (_). Por favor, inténtalo de nuevo.', getMainKeyboard(ctx));
            return;
        }

        if (card.length > 20) {
            await ctx.reply('❌ El dato no puede exceder los 20 caracteres. Por favor, inténtalo de nuevo.', getMainKeyboard(ctx));
            return;
        }
        session.withdrawAccountCard = card;
        // No persistir en la base de datos: mantener el dato en la sesión
        delete session.awaitingWithdrawAccountCard;

        // Si el método no define confirmación (instrucción en blanco/'ninguno'),
        // se omite ese paso y se pide directamente el monto.
        const method = session.withdrawMethod;
        const methodMin = method && method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : 0;
        let balanceForTemplate = '0.00';
        if (method) {
            const cupBalance = parseFloat(user.cup) || 0;
            const usdBalance = parseFloat(user.usd) || 0;
            const rateUSD = await getExchangeRateUSD();
            const totalAvailableCUP = cupBalance + (usdBalance * rateUSD);
            if (method.currency === 'USD') {
                // Mostrar solo saldo USD para retiros en USD
                balanceForTemplate = usdBalance.toFixed(2);
            } else {
                const equivalente = await convertFromCUP(totalAvailableCUP, method.currency);
                balanceForTemplate = equivalente.toFixed(2);
            }
        }
        const currencyCode = session.withdrawTemplateKey || (method ? canonicalizeCurrency(method.currency) : '');
        const hasConfirm = !(method && emptyInstruction(method.confirm));
        let templates = method ? getWithdrawalTemplate(currencyCode, balanceForTemplate, methodMin, method.currency, method) : null;
        if (!templates || templates.length < (hasConfirm ? 2 : 3)) {
            // No usar fallback: cancelar flujo y notificar al usuario
            delete session.awaitingWithdrawAccountCard;
            delete session.withdrawMethod;
            delete session.withdrawTemplateKey;
            delete session.withdrawFlowAllowed;
            await ctx.reply(`⚠️ El método seleccionado (${escapeHTML(method.name)} - ${escapeHTML(method.currency)}) no tiene plantilla válida para continuar. Por favor, contacta al administrador.`, getMainKeyboard(ctx));
            return;
        }
        if (hasConfirm) {
            session.awaitingWithdrawAccountMobile = true;
            await ctx.reply(templates[1], { parse_mode: 'HTML' });
        } else {
            session.awaitingWithdrawAmount = true;
            await ctx.reply(templates[2], { parse_mode: 'HTML' });
        }
        return;
    }

    // Paso 2: móvil / segundo dato (awaitingWithdrawAccountMobile)
    if (session.awaitingWithdrawAccountMobile) {
        const mobile = text.trim();
        if (!mobile) {
            await ctx.reply('❌ El móvil no puede estar vacío. Por favor, indica un número de móvil válido.', getMainKeyboard(ctx));
            return;
        }

        if (!/^\d{8}$/.test(mobile)) {
            await ctx.reply('❌ Indica un número de móvil válido. Por favor, inténtalo de nuevo.', getMainKeyboard(ctx));
            return;
        }

        session.withdrawAccountMobile = mobile;
        // No persistir en la base de datos: mantener el dato en la sesión
        delete session.awaitingWithdrawAccountMobile;
        // Ahora pedir el monto
        session.awaitingWithdrawAmount = true;

        const method = session.withdrawMethod;
        const methodMin = method && method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : 0;
        let balanceForTemplate = '0.00';
        if (method) {
            const cupBalance = parseFloat(user.cup) || 0;
            const usdBalance = parseFloat(user.usd) || 0;
            const rateUSD = await getExchangeRateUSD();
            const totalAvailableCUP = cupBalance + (usdBalance * rateUSD);
            if (method.currency === 'USD') {
                balanceForTemplate = usdBalance.toFixed(2);
            } else {
                const equivalente = await convertFromCUP(totalAvailableCUP, method.currency);
                balanceForTemplate = equivalente.toFixed(2);
            }
        }
        const currencyCode = session.withdrawTemplateKey || (method ? canonicalizeCurrency(method.currency) : '');
        let templates = method ? getWithdrawalTemplate(currencyCode, balanceForTemplate, methodMin, method.currency, method) : null;
        let instruccionesAdicionales = '';
        if (method && (method.currency === 'USDT' || method.currency === 'TRX')) {
            instruccionesAdicionales = `\n\n🔐 <b>Para retiros en ${method.currency}:</b>\n- Después de confirmar el monto, te pediré por separado:\n   • Dirección de wallet\n   • Red (ej: TRC-20 para USDT, sugerida: ${!emptyInstruction(method.confirm) ? method.confirm : 'la que corresponda'})\n- Asegúrate de usar la red correcta para evitar pérdidas.`;
        }
        if (!templates || templates.length < 3) {
            // No usar fallback: cancelar flujo y notificar al usuario
            delete session.awaitingWithdrawAccountMobile;
            delete session.withdrawMethod;
            delete session.withdrawTemplateKey;
            delete session.withdrawFlowAllowed;
            await ctx.reply(`⚠️ El método seleccionado (${escapeHTML(method.name)} - ${escapeHTML(method.currency)}) no tiene plantilla válida para continuar. Por favor, contacta al administrador.`, getMainKeyboard(ctx));
            return;
        }
        await ctx.reply(templates[2], { parse_mode: 'HTML' });
        return;
    }

    // --- Flujo: retiro (awaitingWithdrawAmount) ---
    if (session.awaitingWithdrawAmount) {
        const amountText = text;
        const method = session.withdrawMethod;
        const currency = method.currency;

        const amount = parseFloat(amountText.replace(',', '.'));
        if (isNaN(amount) || amount <= 0) {
            await ctx.reply('❌ Monto inválido. Por favor, envía un número positivo.', getMainKeyboard(ctx));
            return;
        }

        // Usar exclusivamente el mínimo configurado en el método (sin mínimos globales ni fallbacks)
        const methodMin = method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : null;
        if (methodMin === null) {
            await ctx.reply('❌ El método de retiro seleccionado no tiene un mínimo configurado. Contacta al administrador.', getMainKeyboard(ctx));
            return;
        }
        if (amount < methodMin) {
            await ctx.reply(`❌ Monto mínimo: ${methodMin} ${currency}`, getMainKeyboard(ctx));
            return;
        }

        const debitPlan = await buildRealBalanceDebitPlan(user, amount, currency);
        if (!debitPlan.ok) {
            await ctx.reply(
                `${debitPlan.errorMessage || `❌ Saldo insuficiente. Disponible: ${debitPlan.totalAvailableCUP.toFixed(2)} CUP.`}`,
                getMainKeyboard(ctx)
            );
            return;
        }

        if (method.min_amount !== null && amount < method.min_amount) {
            await ctx.reply(`❌ Monto mínimo: ${method.min_amount} ${currency}`, getMainKeyboard(ctx));
            return;
        }
        if (method.max_amount !== null && amount > method.max_amount) {
            await ctx.reply(`❌ Monto máximo: ${method.max_amount} ${currency}`, getMainKeyboard(ctx));
            return;
        }

        // Calcular amountUSD para mostrar y guardar en la base de datos
        let amountUSD = null;
        if (currency === 'USD' || currency === 'USDT') {
            amountUSD = amount;
        } else if (currency === 'CUP') {
            const rate = await getExchangeRateUSD();
            amountUSD = amount / rate;
        } else if (currency === 'TRX' || currency === 'MLC') {
            const rates = await getExchangeRates();
            const rateForCurrency = currency === 'TRX' ? rates.rate_trx : rates.rate_mlc;
            amountUSD = amount * rateForCurrency / rates.rate;
        }

        session.withdrawAmount = amount;
        session.withdrawCurrency = currency;
        session.withdrawAmountUSD = amountUSD;

        // Dependiendo de la moneda, pedimos los datos de la cuenta
        if (currency === 'USDT' || currency === 'TRX') {
            // If wallet+network already provided in session, create the withdraw immediately
            const existingWallet = session.withdrawWallet;
            const existingNetwork = session.withdrawNetwork;
            if (existingWallet && existingNetwork) {
                const accountInfo = `Wallet: ${existingWallet} (Red: ${existingNetwork})`;
                try {
                    // Re-verificar que no haya una solicitud pendiente creada por otro canal
                    const { data: existingPending } = await supabase
                        .from('withdraw_requests')
                        .select('id')
                        .eq('user_id', uid)
                        .eq('status', 'pending')
                        .limit(1);
                    if (existingPending && existingPending.length > 0) {
                        await ctx.reply('⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.');
                        delete session.withdrawWallet; delete session.withdrawNetwork;
                        delete session.withdrawMethod; delete session.withdrawTemplateKey;
                        delete session.withdrawAmount; delete session.withdrawCurrency;
                        delete session.withdrawAmountUSD; delete session.awaitingWithdrawAmount;
                        delete session.withdrawFlowAllowed;
                        return;
                    }
                    const { data: request, error } = await supabase
                        .from('withdraw_requests')
                        .insert({
                            user_id: uid,
                            method_id: method.id,
                            amount: amount,
                            currency: currency,
                            account_info: accountInfo,
                            status: 'pending',
                            amount_usd: amountUSD
                        })
                        .select()
                        .single();

                    if (error) throw error;

                    await ensureBotRolesCache();
                    const withdrawNotifyIds = new Set([...ADMIN_IDS, ...botRolesCache.withdrawApprovers]);
                    const wdKey1 = `withdraw_${request.id}`;
                    const wdEntries1 = [];
                    for (const adminId of withdrawNotifyIds) {
                        try {
                            const sent = await ctx.telegram.sendMessage(adminId,
                                `📤 <b>Nueva solicitud de RETIRO</b>\n` +
                                `👤 Usuario: ${escapeHTML(ctx.from.first_name || 'Usuario')} (${userTagLink(ctx.from.username, uid)})\n` +
                                `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                                `🏦 Método: ${escapeHTML(method.name || '')}\n` +
                                `👝 Wallet: ${escapeHTML(existingWallet)} (Red: ${escapeHTML(existingNetwork)})\n` +
                                `🆔 Solicitud: ${request.id}`,
                                {
                                    parse_mode: 'HTML',
                                    reply_markup: Markup.inlineKeyboard([
                                        [Markup.button.callback('❌ Rechazar', `reject_withdraw_${request.id}`), Markup.button.callback('✅ Aprobar', `approve_withdraw_${request.id}`)]
                                    ]).reply_markup
                                }
                            );
                            if (sent?.message_id) wdEntries1.push({ chatId: adminId, messageId: sent.message_id });
                        } catch (e) {}
                    }
                    if (wdEntries1.length > 0 && bot.pendingNotifications) bot.pendingNotifications.set(wdKey1, wdEntries1);

                    await ctx.reply(
                        `✅ <b>Solicitud de retiro enviada</b>\n` +
                        `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                        `👝 Wallet: ${escapeHTML(existingWallet)}\n` +
                        `🔗 Red: ${escapeHTML(existingNetwork)}\n` +
                        `⏳ Procesaremos tu solicitud a la mayor brevedad. Por favor, espera a que sea aprobada.`,
                        { parse_mode: 'HTML' }
                    );

                    // Cleanup session
                    delete session.withdrawWallet;
                    delete session.withdrawNetwork;
                    delete session.withdrawMethod;
                    delete session.withdrawTemplateKey;
                    delete session.withdrawAmount;
                    delete session.withdrawCurrency;
                    delete session.withdrawAmountUSD;
                    delete session.awaitingWithdrawAmount;
                    delete session.withdrawFlowAllowed;
                } catch (e) {
                    console.error('Error al crear solicitud de retiro cripto (auto):', e);
                    await ctx.reply(`❌ Error al crear la solicitud: ${e.message}`, getMainKeyboard(ctx));
                }
            } else {
                session.awaitingWithdrawWallet = true; // Nuevo estado para pedir wallet
                delete session.awaitingWithdrawAmount;
                await ctx.reply(
                    `✅ Monto aceptado: ${amount} ${String(currency).toUpperCase()} (equivale a ${amountUSD ? amountUSD.toFixed(2) : 'N/A'} USD)\n\n` +
                    `Por favor, escribe tu <b>dirección de wallet</b> para recibir el retiro.\n` +
                    `(Ejemplo: TXYZ... o 0x... según la red)`,
                    { parse_mode: 'HTML' }
                );
            }
        } else {
            // Non-crypto: if account/card or mobile was already provided earlier in the flow,
            // create the withdraw request immediately instead of asking again.
            const existingAccountCard = session.withdrawAccountCard;
            const existingAccountMobile = session.withdrawAccountMobile;
            if (existingAccountCard || existingAccountMobile) {
                const accountInfo = `${existingAccountCard ? `Cuenta: ${existingAccountCard}` : ''}${existingAccountCard && existingAccountMobile ? ' · ' : ''}${existingAccountMobile ? `Confirmación: ${existingAccountMobile}` : ''}`;
                try {
                    const { data: existingPending } = await supabase
                        .from('withdraw_requests')
                        .select('id')
                        .eq('user_id', uid)
                        .eq('status', 'pending')
                        .limit(1);
                    if (existingPending && existingPending.length > 0) {
                        await ctx.reply('⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.');
                        delete session.withdrawAccountCard; delete session.withdrawAccountMobile;
                        delete session.withdrawMethod; delete session.withdrawTemplateKey;
                        delete session.withdrawAmount; delete session.withdrawCurrency;
                        delete session.withdrawAmountUSD; delete session.awaitingWithdrawAmount;
                        delete session.awaitingWithdrawAccount; delete session.withdrawFlowAllowed;
                        return;
                    }
                    const { data: request, error } = await supabase
                        .from('withdraw_requests')
                        .insert({
                            user_id: uid,
                            method_id: method.id,
                            amount: amount,
                            currency: currency,
                            account_info: accountInfo,
                            status: 'pending',
                            amount_usd: amountUSD
                        })
                        .select()
                        .single();

                    if (error) throw error;

                    await ensureBotRolesCache();
                    const withdrawNotifyIds2 = new Set([...ADMIN_IDS, ...botRolesCache.withdrawApprovers]);
                    const wdKey2 = `withdraw_${request.id}`;
                    const wdEntries2 = [];
                    for (const adminId of withdrawNotifyIds2) {
                        try {
                            const sent = await ctx.telegram.sendMessage(adminId,
                                `📤 <b>Nueva solicitud de RETIRO</b>\n` +
                                `👤 Usuario: ${escapeHTML(ctx.from.first_name || 'Usuario')} (${userTagLink(ctx.from.username, uid)})\n` +
                                `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                                `🏦 Método: ${escapeHTML(method.name || '')}\n` +
                                `${existingAccountCard ? `${({CUP:'🇨🇺',USD:'💵',MLC:'🏦',USDT:'🪙',TRX:'🪙'}[currency]||'💳')} Cuenta: ${escapeHTML(existingAccountCard)}` : ''}${existingAccountCard && existingAccountMobile ? '\n' : ''}${existingAccountMobile ? `📞 Confirmación: ${escapeHTML(existingAccountMobile)}` : ''}\n` +
                                `🆔 Solicitud: ${request.id}`,
                                {
                                    parse_mode: 'HTML',
                                    reply_markup: Markup.inlineKeyboard([
                                        [Markup.button.callback('❌ Rechazar', `reject_withdraw_${request.id}`), Markup.button.callback('✅ Aprobar', `approve_withdraw_${request.id}`)]
                                    ]).reply_markup
                                }
                            );
                            if (sent?.message_id) wdEntries2.push({ chatId: adminId, messageId: sent.message_id });
                        } catch (e) {}
                    }
                    if (wdEntries2.length > 0 && bot.pendingNotifications) bot.pendingNotifications.set(wdKey2, wdEntries2);

                    const cardEmoji = { CUP: '🇨🇺', USD: '💵', MLC: '🏦', USDT: '🪙', TRX: '🪙' }[currency] || '💳';
                    await ctx.reply(
                        `✅ <b>Solicitud de retiro enviada</b>\n` +
                        `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                        `${existingAccountCard ? `${cardEmoji} Cuenta: ${escapeHTML(existingAccountCard)}\n` : ''}` +
                        `${existingAccountMobile ? `📞 Confirmación: ${escapeHTML(existingAccountMobile)}\n` : ''}` +
                        `⏳ Procesaremos tu solicitud a la mayor brevedad. Por favor, espera a que sea aprobada.`,
                        { parse_mode: 'HTML' }
                    );

                    // Cleanup session
                    delete session.withdrawAccountCard;
                        delete session.withdrawAccountMobile;
                    delete session.withdrawMethod;
                    delete session.withdrawTemplateKey;
                    delete session.withdrawAmount;
                    delete session.withdrawCurrency;
                    delete session.withdrawAmountUSD;
                    delete session.awaitingWithdrawAmount;
                    delete session.awaitingWithdrawAccount;
                    delete session.withdrawFlowAllowed;
                } catch (e) {
                    console.error('Error al crear solicitud de retiro (auto):', e);
                    await ctx.reply(`❌ Error al crear la solicitud: ${e.message}`, getMainKeyboard(ctx));
                }
            } else {
                // If the user already provided card/mobile earlier in the flow, use those
                // values to create the withdraw request immediately instead of asking again.
                const existingCard = session.withdrawAccountCard;
                const existingMobile = session.withdrawAccountMobile;
                if (existingCard || existingMobile) {
                    const accountInfo = `${existingCard ? `Cuenta: ${existingCard}` : ''}${existingCard && existingMobile ? ' · ' : ''}${existingMobile ? `Confirmación: ${existingMobile}` : ''}`;
                    try {
                        const { data: existingPending } = await supabase
                            .from('withdraw_requests')
                            .select('id')
                            .eq('user_id', uid)
                            .eq('status', 'pending')
                            .limit(1);
                        if (existingPending && existingPending.length > 0) {
                            await ctx.reply('⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.');
                            delete session.withdrawAccountCard; delete session.withdrawAccountMobile;
                            delete session.withdrawMethod; delete session.withdrawTemplateKey;
                            delete session.withdrawAmount; delete session.withdrawCurrency;
                            delete session.withdrawAmountUSD; delete session.awaitingWithdrawAmount;
                            delete session.withdrawFlowAllowed;
                            return;
                        }
                        const { data: request, error } = await supabase
                            .from('withdraw_requests')
                            .insert({
                                user_id: uid,
                                method_id: method.id,
                                amount: amount,
                                currency: currency,
                                account_info: accountInfo,
                                status: 'pending',
                                amount_usd: amountUSD
                            })
                            .select()
                            .single();

                        if (error) throw error;

                        // Notify admins
                        await ensureBotRolesCache();
                        const withdrawNotifyIds3 = new Set([...ADMIN_IDS, ...botRolesCache.withdrawApprovers]);
                        const wdKey3 = `withdraw_${request.id}`;
                        const wdEntries3 = [];
                        for (const adminId of withdrawNotifyIds3) {
                            try {
                                const sent = await ctx.telegram.sendMessage(adminId,
                                    `📤 <b>Nueva solicitud de RETIRO</b>\n` +
                                    `👤 Usuario: ${escapeHTML(ctx.from.first_name || 'Usuario')} (${userTagLink(ctx.from.username, uid)})\n` +
                                    `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                                    `🏦 Método: ${escapeHTML(method.name || '')}\n` +
                                    `${existingCard ? `${({CUP:'🇨🇺',USD:'💵',MLC:'🏦',USDT:'🪙',TRX:'🪙'}[currency]||'💳')} Cuenta: ${escapeHTML(existingCard)}` : ''}${existingCard && existingMobile ? '\n' : ''}${existingMobile ? `📞 Confirmación: ${escapeHTML(existingMobile)}` : ''}\n` +
                                    `🆔 Solicitud: ${request.id}`,
                                {
                                    parse_mode: 'HTML',
                                    reply_markup: Markup.inlineKeyboard([
                                        [Markup.button.callback('❌ Rechazar', `reject_withdraw_${request.id}`),
                                         Markup.button.callback('✅ Aprobar', `approve_withdraw_${request.id}`)]
                                    ]).reply_markup
                                }
                            );
                            if (sent?.message_id) wdEntries3.push({ chatId: adminId, messageId: sent.message_id });
                            } catch (e) {}
                        }
                        if (wdEntries3.length > 0 && bot.pendingNotifications) bot.pendingNotifications.set(wdKey3, wdEntries3);

                        const cardEmoji = { CUP: '🇨🇺', USD: '💵', MLC: '🏦', USDT: '🪙', TRX: '🪙' }[currency] || '💳';
                        await ctx.reply(
                            `✅ <b>Solicitud de retiro enviada</b>\n` +
                            `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                            `${existingCard ? `${cardEmoji} Cuenta: ${escapeHTML(existingCard)}\n` : ''}` +
                            `${existingMobile ? `📞 Confirmación: ${escapeHTML(existingMobile)}\n` : ''}` +
                            `⏳ Procesaremos tu solicitud a la mayor brevedad. Por favor, espera a que sea aprobada.`,
                            { parse_mode: 'HTML' }
                        );

                        // cleanup session fields used for the withdraw flow
                        delete session.withdrawAccountCard;
                        delete session.withdrawAccountMobile;
                        delete session.withdrawMethod;
                        delete session.withdrawTemplateKey;
                        delete session.withdrawAmount;
                        delete session.withdrawCurrency;
                        delete session.withdrawAmountUSD;
                        delete session.awaitingWithdrawAmount;
                        delete session.withdrawFlowAllowed;
                    } catch (e) {
                        console.error('Error creando solicitud de retiro (auto):', e);
                        await ctx.reply(`❌ Error al crear la solicitud: ${e.message}`, getMainKeyboard(ctx));
                    }
                } else {
                    session.awaitingWithdrawAccount = true;
                    delete session.awaitingWithdrawAmount;
                    const cardInstruccion = (method && !emptyInstruction(method.card)) ? String(method.card).trim() : null;
                    await ctx.reply(
                        `✅ Monto aceptado: ${amount} ${String(currency).toUpperCase()} (equivale a ${amountUSD ? amountUSD.toFixed(2) : 'N/A'} USD)\n\n` +
                        (cardInstruccion ? `${cardInstruccion}\n\n` : ''),
                        { parse_mode: 'HTML' }
                    );
                }
            }
        }
        return;
    }

    // --- Flujo: retiro cripto - wallet ---
    if (session.awaitingWithdrawWallet) {
        const wallet = text.trim();
        if (!wallet) {
            await ctx.reply('❌ La dirección no puede estar vacía. Por favor, ingresa una dirección válida.', getMainKeyboard(ctx));
            return;
        }
        session.withdrawWallet = wallet;
        delete session.awaitingWithdrawWallet;
        session.awaitingWithdrawNetwork = true;
        // Usar la plantilla definida en withdrawalTemplates (índice 1 = pedir red)
        const method = session.withdrawMethod;
        const methodMin = method && method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : 0;
        // calcular saldo para plantilla
        let balanceForTemplate = '0.00';
        try {
            const cupBalance = parseFloat(user.cup) || 0;
            const usdBalance = parseFloat(user.usd) || 0;
            const rateUSD = await getExchangeRateUSD();
            const totalAvailableCUP = cupBalance + (usdBalance * rateUSD);
            if (method) {
                if (method.currency === 'USD') {
                    balanceForTemplate = usdBalance.toFixed(2);
                } else {
                    const equivalente = await convertFromCUP(totalAvailableCUP, method.currency);
                    balanceForTemplate = equivalente.toFixed(2);
                }
            }
        } catch (e) {
            console.warn('Error calculando balance para plantilla:', e.message);
        }

        const currencyCode = method ? canonicalizeCurrency(method.currency) : '';
        const templates = method ? getWithdrawalTemplate(currencyCode, balanceForTemplate, methodMin, method.currency, method) : null;
        if (!templates || templates.length < 2) {
            // No usar fallback: cancelar flujo y notificar al usuario
            delete session.awaitingWithdrawNetwork;
            delete session.withdrawMethod;
            delete session.withdrawTemplateKey;
            delete session.withdrawFlowAllowed;
            await ctx.reply(`⚠️ El método seleccionado (${method ? escapeHTML(method.name) : '??'} - ${method ? escapeHTML(method.currency) : '??'}) no tiene plantilla válida para continuar. Por favor, contacta al administrador.`, getMainKeyboard(ctx));
            return;
        }

        await ctx.reply(templates[1], { parse_mode: 'HTML' });
        return;
    }

    // --- Flujo: retiro cripto - red ---
    if (session.awaitingWithdrawNetwork) {
        const network = text.trim();
        if (!network) {
            await ctx.reply('❌ La red no puede estar vacía. Por favor, ingresa la red.', getMainKeyboard(ctx));
            return;
        }
        // Save network in session and move to asking amount
        session.withdrawNetwork = network;
        delete session.awaitingWithdrawNetwork;
        session.awaitingWithdrawAmount = true;

        const method = session.withdrawMethod;
        const methodMin = method && method.min_amount !== null && method.min_amount !== undefined ? parseFloat(method.min_amount) : 0;
        // calcular saldo para plantilla
        let balanceForTemplate = '0.00';
        try {
            const cupBalance = parseFloat(user.cup) || 0;
            const usdBalance = parseFloat(user.usd) || 0;
            const rateUSD = await getExchangeRateUSD();
            const totalAvailableCUP = cupBalance + (usdBalance * rateUSD);
            if (method) {
                if (method.currency === 'USD') {
                    balanceForTemplate = usdBalance.toFixed(2);
                } else {
                    const equivalente = await convertFromCUP(totalAvailableCUP, method.currency);
                    balanceForTemplate = equivalente.toFixed(2);
                }
            }
        } catch (e) {
            console.warn('Error calculando balance para plantilla:', e.message);
        }

        const currencyCode = method ? canonicalizeCurrency(method.currency) : '';
        const templates = method ? getWithdrawalTemplate(currencyCode, balanceForTemplate, methodMin, method.currency, method) : null;
        let instruccionesAdicionales = '';
        if (method && (method.currency === 'USDT' || method.currency === 'TRX')) {
            instruccionesAdicionales = `\n\n🔐 <b>Para retiros en ${method.currency}:</b>\n- Después de confirmar el monto, te pediré por separado:\n   • Dirección de wallet\n   • Red (ej: TRC-20 para USDT, sugerida: ${!emptyInstruction(method.confirm) ? method.confirm : 'la que corresponda'})\n- Asegúrate de usar la red correcta para evitar pérdidas.`;
        }

        if (templates && templates.length >= 3) {
            await ctx.reply(templates[2], { parse_mode: 'HTML' });
        } else {
            // No usar mensaje por defecto: cancelar flujo y notificar al usuario
            delete session.awaitingWithdrawAmount;
            delete session.withdrawMethod;
            delete session.withdrawTemplateKey;
            delete session.withdrawFlowAllowed;
            await ctx.reply(`⚠️ El método seleccionado (${escapeHTML(method.name)} - ${escapeHTML(method.currency)}) no tiene plantilla válida para continuar. Por favor, contacta al administrador.`, getMainKeyboard(ctx));
            return;
        }
        return;
    }

    // --- Flujo: retiro no cripto - cuenta ---
    if (session.awaitingWithdrawAccount) {
        const accountInfo = /^\w+:\s/.test(text) ? text : `Cuenta: ${text}`;
        const amount = session.withdrawAmount;
        const currency = session.withdrawCurrency;
        const method = session.withdrawMethod;
        const amountUSD = session.withdrawAmountUSD;
        try {
            const { data: existingPending } = await supabase
                .from('withdraw_requests')
                .select('id')
                .eq('user_id', uid)
                .eq('status', 'pending')
                .limit(1);
            if (existingPending && existingPending.length > 0) {
                await ctx.reply('⚠️ Tienes una solicitud en espera de aprobación. Por favor, vuelve cuando sea procesada.');
                delete session.awaitingWithdrawAccount; delete session.withdrawMethod;
                delete session.withdrawTemplateKey; delete session.withdrawAmount;
                delete session.withdrawCurrency; delete session.withdrawAmountUSD;
                delete session.withdrawFlowAllowed;
                return;
            }
            const { data: request, error } = await supabase
                .from('withdraw_requests')
                .insert({
                    user_id: uid,
                    method_id: method.id,
                    amount: amount,
                    currency: currency,
                    account_info: accountInfo,
                    status: 'pending',
                    amount_usd: amountUSD
                })
                .select()
                .single();

            if (error) throw error;

            await ensureBotRolesCache();
            const withdrawNotifyIds4 = new Set([...ADMIN_IDS, ...botRolesCache.withdrawApprovers]);
            const wdKey4 = `withdraw_${request.id}`;
            const wdEntries4 = [];
            for (const adminId of withdrawNotifyIds4) {
                try {
                    const sent = await bot.telegram.sendMessage(adminId,
                        `📤 <b>Nueva solicitud de RETIRO</b>\n` +
                        `👤 Usuario: ${escapeHTML(ctx.from.first_name || 'Usuario')} (${userTagLink(ctx.from.username, uid)})\n` +
                        `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                        `🏦 Método: ${escapeHTML(method.name)}\n` +
                        `${({CUP:'🇨🇺',USD:'💵',MLC:'🏦',USDT:'🪙',TRX:'🪙'}[currency]||'💳')} ${escapeHTML(accountInfo)}\n` +
                        `🆔 Solicitud: ${request.id}`,
                        {
                            parse_mode: 'HTML',
                            reply_markup: Markup.inlineKeyboard([
                                [Markup.button.callback('❌ Rechazar', `reject_withdraw_${request.id}`),
                                 Markup.button.callback('✅ Aprobar', `approve_withdraw_${request.id}`)]
                            ]).reply_markup
                        }
                    );
                    if (sent?.message_id) wdEntries4.push({ chatId: adminId, messageId: sent.message_id });
                } catch (e) {}
            }
            if (wdEntries4.length > 0 && bot.pendingNotifications) bot.pendingNotifications.set(wdKey4, wdEntries4);

            await ctx.reply(
                `✅ <b>Solicitud de retiro enviada</b>\n` +
                `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
                `${escapeHTML(accountInfo)}\n` +
                `⏳ Procesaremos tu solicitud a la mayor brevedad. Te avisaremos cuando esté lista.`,
                { parse_mode: 'HTML' }
            );
        } catch (e) {
            console.error(e);
            await ctx.reply(`❌ Error al crear la solicitud: ${e.message}`, getMainKeyboard(ctx));
        }

        delete session.awaitingWithdrawAccount;
        delete session.withdrawMethod;
        delete session.withdrawTemplateKey;
        delete session.withdrawAmount;
        delete session.withdrawCurrency;
        delete session.withdrawAmountUSD;
        delete session.withdrawFlowAllowed;
        return;
    }

    // --- Flujo: transferencia - destino ---
    if (session.awaitingTransferTarget) {
        try {
            let targetIdentifier = text.trim();
            if (targetIdentifier.startsWith('@')) {
                targetIdentifier = targetIdentifier.slice(1);
            }
            let targetUser = null;
            if (targetIdentifier) {
                const { data: userByUsername } = await supabase
                    .from('users')
                    .select('telegram_id, username, first_name')
                    .eq('username', targetIdentifier)
                    .maybeSingle();
                if (userByUsername) {
                    targetUser = userByUsername;
                } else {
                    const targetId = parseInt(targetIdentifier);
                    if (!isNaN(targetId)) {
                        const { data: userById } = await supabase
                            .from('users')
                            .select('telegram_id, username, first_name')
                            .eq('telegram_id', targetId)
                            .maybeSingle();
                        if (userById) {
                            targetUser = userById;
                        }
                    }
                }
            }

            if (!targetUser) {
                await ctx.reply(
                    '❌ Usuario no encontrado. Asegúrate de que el nombre de usuario sea correcto o de que el ID numérico esté registrado.\n\n' + 'Por favor, ingresa el usuario correctamente',
                    getMainKeyboard(ctx)
                );
                // ⚠️ NO borramos session.awaitingTransferTarget, así el usuario sigue en el flujo
                return;
            }
            if (targetUser.telegram_id === uid) {
                await ctx.reply(
                    '❌ No puedes transferirte saldo a ti mismo. Elige otro usuario.\n\n',
                    getMainKeyboard(ctx)
                );
                // ⚠️ Tampoco borramos la sesión aquí
                return;
            }

            // Usuario válido – avanzar al siguiente paso
            session.transferTarget = targetUser.telegram_id;
            const currency = session.transferCurrency; // 'CUP' o 'USD'
            const min = await getTransferMin(currency);
            let minLine = (min !== null && min > 0) ? `\nMínimo: ${min} ${currency}` : '';
            session.awaitingTransferAmount = true;
            delete session.awaitingTransferTarget;

            const example = session.transferCurrency === 'USD' ? '10 USD' : '500 CUP';
            await safeEdit(ctx,
                `📥 <b>Por favor, envía el monto que deseas transferir</b> (ej: <code>${example}</code>).`,
                null
            );
            return;
        } catch (e) {
            console.error('Error inesperado en transferencia destino:', e);
            await ctx.reply(
                '❌ Ocurrió un error inesperado al buscar el usuario destino. Inténtalo de nuevo o cancela.',
                getMainKeyboard(ctx)
            );
            // Tampoco se borra session.awaitingTransferTarget para permitir reintento
            return;
        }
    }

    // --- Flujo: transferencia - monto ---
    if (session.awaitingTransferAmount) {
        let transferDebitDone = false;
        let transferOrigCup = 0, transferOrigUsd = 0, debitedCup = 0, debitedUsd = 0;
        try {
        const parsed = parseAmountWithCurrency(text);

        if (!parsed) {
            const example = session.transferCurrency === 'USD' ? '10 USD' : '500 CUP';
            // Si el usuario pone un monto inválido, NO limpiar la sesión, solo pedir de nuevo
            await ctx.reply(`❌ Formato inválido. Debe ser monto moneda (ej: ${example}).`, getMainKeyboard(ctx));
            return;
        }

        const amount = parsed.amount;
        const currency = parsed.currency;

        if (currency !== session.transferCurrency) {
            await ctx.reply(
                `❌ La moneda del monto solicitado no coincide con la del método. Por favor, envía el monto en ${session.transferCurrency}.`,
                getMainKeyboard(ctx)
            );
            return; // Se mantiene el flujo, el usuario puede reintentar
        }
        
        // Obtener mínimo de transferencia (configuración admin o fallback)
        const transferMin = await getTransferMin(currency);
        if (transferMin !== null && transferMin > 0 && amount < transferMin) {
            await ctx.reply(`❌ El monto mínimo para transferir es ${transferMin} ${currency}.`, getMainKeyboard(ctx));
            return;
        }


        // === FLUJO DE TRANSFERENCIA IGUAL AL BACKEND ===
        // 1. Validar usuario destino
        const targetUserId = session.transferTarget;
        if (!targetUserId) {
            await ctx.reply('❌ Usuario destino no encontrado. Reinicia la transferencia.', getMainKeyboard(ctx));
            return;
        }
        if (targetUserId === uid) {
            await ctx.reply('❌ No puedes transferirte a ti mismo.', getMainKeyboard(ctx));
            return;
        }
        // 2. Obtener usuario destino
        const { data: targetUser, error: targetError } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', targetUserId)
            .single();
        if (targetError || !targetUser) {
            await ctx.reply('❌ Usuario destino no encontrado.', getMainKeyboard(ctx));
            return;
        }
        // 3. Validar saldo suficiente: usar saldo real (CUP + USD convertido) cuando corresponda
        let cupDebit = 0, usdDebit = 0;
        try {
            const debitPlan = await buildRealBalanceDebitPlan(user, amount, currency);
            if (!debitPlan.ok) {
                await ctx.reply(debitPlan.errorMessage || '❌ Saldo insuficiente para transferir.', getMainKeyboard(ctx));
                return;
            }
            cupDebit = parseFloat(debitPlan.cupDebit) || 0;
            usdDebit = parseFloat(debitPlan.usdDebit) || 0;
        } catch (e) {
            console.error('Error building debit plan for transfer (bot):', e);
            await ctx.reply('❌ Error al validar saldo. Intenta nuevamente.', getMainKeyboard(ctx));
            return;
        }
        debitedCup = cupDebit;
        debitedUsd = usdDebit;
        // 4. Debitar origen usando el plan calculado
        transferOrigCup = parseFloat(user.cup) || 0;
        transferOrigUsd = parseFloat(user.usd) || 0;
        const updates = {};
        if (cupDebit && cupDebit > 0) {
            const curCup = parseFloat(user.cup) || 0;
            updates.cup = Math.max(0, curCup - cupDebit);
        }
        if (usdDebit && usdDebit > 0) {
            const curUsd = parseFloat(user.usd) || 0;
            updates.usd = Math.max(0, curUsd - usdDebit);
        }
        updates.updated_at = new Date();
        await supabase.from('users').update(updates).eq('telegram_id', uid);
        transferDebitDone = true;

        // 5. Acreditar al receptor (LÓGICA CORREGIDA)
        const { data: freshTarget } = await supabase
            .from('users')
            .select('*')
            .eq('telegram_id', targetUserId)
            .single();
        const targetBefore = freshTarget || targetUser;

        const targetCupBefore = parseFloat(targetBefore.cup) || 0;
        const targetUsdBefore = parseFloat(targetBefore.usd) || 0;
        let targetBonus = (() => {
            const raw = targetBefore.bonus_cup;
            return (raw !== null && raw !== undefined && !isNaN(parseFloat(raw))) ? parseFloat(raw) : 0;
        })();

        const originalTargetBonus = targetBonus;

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
        let bonusMovedCup = 0;

        // Colocación del importe
        if (isCompletelyNew) {
            if (currency === 'CUP') {
                finalBonus += amount;
            } else if (currency === 'USD') {
                finalBonus += amount * rateUSD;
            }
        } else {
            if (currency === 'CUP') {
                finalCup += amount;
            } else if (currency === 'USD') {
                finalUsd += amount;
            }
        }

        // Migración
        if (finalBonus > 0) {
            const totalEquivalentCUP = finalCup
                + (finalUsd * rateUSD)
                + finalBonus;
            if (totalEquivalentCUP >= thresholdForBonusMigration - 0.001) {
                if (isCompletelyNew && currency === 'USD') {
                    const transferWorthCUP = amount * rateUSD;
                    finalUsd += amount;
                    finalCup += originalTargetBonus + transferWorthCUP;
                    bonusMovedCup = originalTargetBonus;
                    finalBonus = 0;
                } else {
                    finalCup += finalBonus;
                    bonusMovedCup = originalTargetBonus;
                    finalBonus = 0;
                }
            }
        }

        // Guardar en BD
        const targetUpdate = {
            cup: finalCup,
            usd: finalUsd,
            bonus_cup: finalBonus,
            bonus_updated_by_admin: null,
            updated_at: new Date()
        };
        await supabase.from('users').update(targetUpdate).eq('telegram_id', targetUserId);

        // 6. Notificar a ambos usuarios
        // Mensaje de éxito personalizado
        const senderName = ctx.from.first_name || ctx.from.username || String(uid);
        const receiverName = targetUser.first_name || targetUser.username || String(targetUserId);
        await ctx.reply(
            `✅ Transferencia realizada con éxito:\n` +
            `💰 Monto: ${amount} ${String(currency).toUpperCase()}\n` +
            `👤 De: ${senderName}\n` +
            `👤 A: ${receiverName}`,
            getMainKeyboard(ctx)
        );
        // 6. Notificar al receptor
        try {
            // const senderName = escapeHTML(ctx.from.first_name || ctx.from.username || String(uid));
            let message = `🔄 <b>Has recibido una transferencia</b>\n\n` +
                `👤 De: ${senderName}\n`;

            // Mostrar el monto y moneda como en el formato original
            if (currency === 'USD') {
                message += `💰 Monto: ${amount} USD\nℹ️ Con tu saldo USD también puedes transferir en CUP; además retirar en CUP, USDT, TRX o MLC según los métodos disponibles.\n`;
            } else {
                message += `💰 Monto: ${amount} CUP\n`;
            }

            // Lógica de bono migrado o acumulado (solo para isFirstTimeReceiver)
            if (isCompletelyNew) {
                if (bonusMovedCup > 0) {
                    // El bono completo se migró a CUP
                    message += `🎁 Tu bono de bienvenida de ${originalTargetBonus.toFixed(2)} CUP se ha movido a tu saldo principal.\n`;
                } else if (finalBonus > 0) {
                    // No migró, se acumuló en el bono
                    if (currency === 'USD') {
                        const addedCUP = (amount * rateUSD).toFixed(2);
                        message += `🎁 Han sido añadidos ${addedCUP} CUP a tu bono de bienvenida actual.\n`;
                    } else {
                        message += `🎁 Han sido añadidos  ${amount.toFixed(2)} CUP a tu bono de bienvenida actual.\n`;
                    }
                }
            } else {
                // Por si hay q poner mensaje nuevo aqui
            }

            message += `📊 Saldo actualizado.`;
            await bot.telegram.sendMessage(targetUserId, message, { parse_mode: 'HTML' });
        } catch (e) {
            // Silenciar error de notificación
        }
        // 7. Limpiar sesión
        delete session.awaitingTransferAmount;
        delete session.transferTarget;
        delete session.transferDepositMethod;
        delete session.transferCurrency;
        return;
    } catch (transferErr) {
        console.error('Error en flujo de transferencia (bot):', transferErr?.message || transferErr);
        if (transferDebitDone) {
            try {
                const { data: cur } = await supabase.from('users')
                    .select('cup, usd').eq('telegram_id', uid).single();
                await supabase.from('users').update({
                    cup: (parseFloat(cur?.cup) || 0) + debitedCup,
                    usd: (parseFloat(cur?.usd) || 0) + debitedUsd,
                    bonus_updated_by_admin: null,
                    updated_at: new Date()
                }).eq('telegram_id', uid);
            } catch (rollbackErr) {
                console.error('Error en rollback de transferencia (bot):', rollbackErr?.message || rollbackErr);
            }
        }
        delete session.awaitingTransferAmount;
        delete session.transferTarget;
        delete session.transferDepositMethod;
        delete session.transferCurrency;
        await ctx.reply('❌ Error al procesar la transferencia. Si el saldo fue debitado, contacta al administrador.', getMainKeyboard(ctx)).catch(() => {});
    }
    }

    // 4. Si no hay ningún flujo activo, se trata como mensaje de soporte
    // Solo si el usuario no es admin (para evitar que los admins se envíen soporte a sí mismos)
    // --- Flujo: apuesta (awaitingBet) ---
    if (session.awaitingBet) {
        // Verificar que la sesión siga en horario permitido
        const betLottery = session.lottery;
        if (betLottery) {
            const region = regionMap[betLottery];
            if (region) {
                const schedule = getAllowedHours(region.key);
                const now = moment.tz(TIMEZONE);
                const currentMinutes = now.hours() * 60 + now.minutes();
                const isAllowed = schedule.slots.some(slot => {
                    const startMinutes = slot.start * 60;
                    const endMinutes = slot.end * 60;
                    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
                });
                if (!isAllowed) {
                    await ctx.reply(buildScheduleUnavailableMessage(betLottery), { parse_mode: 'HTML', reply_markup: getMainKeyboard(ctx).reply_markup });
                    delete session.awaitingBet;
                    delete session.betType;
                    delete session.sessionId;
                    return;
                }
            }
        }

        const betType = session.betType;
        const rawText = text;
        const parsed = parseBetMessage(rawText, betType);
        if (!parsed || !parsed.ok) {
            await ctx.reply('❌ Formato inválido. Por favor, formula correctamente tu apuesta.', getMainKeyboard(ctx));
            return;
        }

        const playSessionId = session.sessionId;
        if (!playSessionId) {
            await ctx.reply('❌ No se encontró la sesión de juego activa. Por favor inicia de nuevo con 🎲 Jugar.', getMainKeyboard(ctx));
            delete session.awaitingBet;
            return;
        }

        try {
            const totalCUP = parseFloat(parsed.totalCUP || 0);
            const totalUSD = parseFloat(parsed.totalUSD || 0);

            // Obtener los límites/configuración de precio para este tipo de jugada
            const { data: price } = await supabase
                .from('play_prices')
                .select('payout_multiplier, min_cup, min_usd, max_cup, max_usd')
                .eq('bet_type', betType)
                .maybeSingle();

            // Validar mínimos por ítem individual
            for (const it of parsed.items) {
                if (it.cup && it.cup > 0) {
                    if (price && price.min_cup !== null && price.min_cup !== undefined && it.cup < parseFloat(price.min_cup)) {
                        await ctx.reply(`❌ Mínimo en CUP: ${parseFloat(price.min_cup).toFixed(2)}`, getMainKeyboard(ctx));
                        return;
                    }
                }
                if (it.usd && it.usd > 0) {
                    if (price && price.min_usd !== null && price.min_usd !== undefined && it.usd < parseFloat(price.min_usd)) {
                        await ctx.reply(`❌ Mínimo en USD: ${parseFloat(price.min_usd).toFixed(2)}`, getMainKeyboard(ctx));
                        return;
                    }
                }
            }

            // Validar saldos y permitir usar bono_cup junto con cup para pagar jugadas en CUP
            // (se valida ANTES de los límites para que el recorte al máximo solo aplique
            // cuando sea el ÚNICO error de la jugada)
            const cupBalance = parseFloat(user.cup) || 0;
            const usdBalance = parseFloat(user.usd) || 0;
            const bonusBalance = parseFloat(user.bonus_cup) || 0;

            if (totalCUP <= 0 && totalUSD <= 0) {
                await ctx.reply('❌ No se detectó monto en CUP ni USD en la jugada.', getMainKeyboard(ctx));
                return;
            }

            // Para CUP permitimos combinar saldo principal + bono
            if (totalCUP > 0) {
                const totalAvailableCUP = cupBalance + bonusBalance;
                if (totalAvailableCUP < totalCUP) {
                    await ctx.reply(`❌ Saldo CUP insuficiente. Por favor, recarga.`, getMainKeyboard(ctx));
                    return;
                }
            }

            if (totalUSD > 0 && usdBalance < totalUSD) {
                await ctx.reply(`❌ Saldo USD insuficiente. Por favor, recarga.`, getMainKeyboard(ctx));
                return;
            }

            // Validar máximos acumulados por número único
            const limitCheck = await validateBetLimits(parsed.items, betType, price, {
                userId: uid,
                sessionId: playSessionId,
                excludeBetId: null
            });
            if (!limitCheck.ok) {
                // Números ya apostados a su máximo con al menos otro número
                // aprovechable: mismo aviso ⚠️ que la web. Al continuar se descartan
                // los que ya estaban en su tope y se aplica el resto de la jugada.
                // Va antes del modal clásico para que, si hay un número al tope, el
                // aviso sea el de "ya en su máximo" y no el de recorte/omisión.
                const maxedOverall = maxedExceeders(limitCheck.exceedData, null);
                const hayMaxed = maxedOverall.cup.length > 0 || maxedOverall.usd.length > 0;
                let isMaxedFlow = hayMaxed;
                if (isMaxedFlow) {
                    // Solo preguntar si el recorte deja algo aplicable; si todos los
                    // números de la línea estaban en su tope, sigue el error plano.
                    const prueba = clampItemsToMax(parsed.items, betType, limitCheck.exceedData);
                    isMaxedFlow = prueba.totalCUP > 0 || prueba.totalUSD > 0;
                }
                if (isMaxedFlow) {
                    session.pendingMaxedOverride = {
                        betType,
                        rawText,
                        items: parsed.items,
                        sessionId: playSessionId,
                        lottery: session.lottery || null,
                        exceedData: limitCheck.exceedData,
                        canon: Array.from(canonizeItems(parsed.items, betType))
                    };
                    // Telegram dibuja los botones de izquierda a derecha: el
                    // "No" va a la izquierda y el "Sí, continuar" a la derecha.
                    session.pendingMaxedOverride = {
                        betType,
                        rawText,
                        items: parsed.items,
                        sessionId: playSessionId,
                        lottery: session.lottery || null,
                        exceedData: limitCheck.exceedData,
                        canon: Array.from(canonizeItems(parsed.items, betType))
                    };
                    const sentMaxed = await ctx.reply(maxedNoticeText(betType, maxedOverall, limitCheck.exceedData, { esEdicion: false }), {
                        reply_markup: Markup.inlineKeyboard([
                            [Markup.button.callback('❌ No, abortar', 'bet_maxed_abort'),
                             Markup.button.callback('✅ Sí, continuar', 'bet_maxed_accept')]
                        ]).reply_markup
                    });
                    try {
                        if (bot.pendingLimitModals) {
                            const modalKey = getModalKey(session.lottery || '', betType, uid);
                            bot.pendingLimitModals.set(modalKey, {
                                chatId: ctx.chat.id,
                                messageId: sentMaxed.message_id,
                                type: 'bet_maxed',
                                fromId: ctx.from.id,
                                at: Date.now(),
                                canon: Array.from(canonizeItems(parsed.items, betType)),
                                betType,
                                sessionId: playSessionId,
                                lottery: session.lottery || null
                            });
                        }
                    } catch (e) {}
                    return;
                }
                if (limitCheck.confirmable) {
                    // Único error: números repetidos que exceden el máximo → preguntar
                    // si se apuesta hasta el máximo permitido (recorte) o se cancela.
                    session.pendingBetOverride = {
                        betType,
                        rawText,
                        items: parsed.items,
                        sessionId: playSessionId,
                        lottery: session.lottery || null,
                        exceedData: limitCheck.exceedData,
                        error: limitCheck.error,
                        canon: Array.from(canonizeItems(parsed.items, betType))
                    };
                    const admissibleLines = admissibleLinesForNumbers(parsed.items, betType, limitCheck.exceedData);
                    // El pronombre se refiere a "el monto admisible" mostrado en la
                    // línea. Singular ("apostárselo") SOLO si hay un solo número
                    // excedido y su línea dice exactamente 1.00 CUP o 1.00 USD.
                    // Mismo criterio que la web (app.html).
                    const isSingleOne = admissibleLines.length === 1
                        && /:\s*1\.00 (CUP|USD)\.$/.test(admissibleLines[0]);
                    const question = isSingleOne
                        ? '¿Deseas apostárselo?'
                        : '¿Deseas apostárselos?';
                    const admissibleLine = admissibleLines.length > 0 ? `\n\n${admissibleLines.join('\n')}` : '';
                    const omitLabel = betType === 'centena' ? '❌ No, omitirla(s)' : '❌ No, omitirlo(s)';
                    // Telegram dibuja los botones de izquierda a derecha: el
                    // "No" va a la izquierda y el "Sí, apostar" a la derecha.
                    const sentOverride = await ctx.reply(`${limitCheck.error}${admissibleLine}\n${question}`, {
                        reply_markup: Markup.inlineKeyboard([
                            [Markup.button.callback(omitLabel, 'bet_override_reject'),
                             Markup.button.callback('✅ Sí, apostar', 'bet_override_accept')]
                        ]).reply_markup
                    });
                    try {
                        if (bot.pendingLimitModals) {
                            const modalKey = getModalKey(session.lottery || '', betType, uid);
                            bot.pendingLimitModals.set(modalKey, {
                                chatId: ctx.chat.id,
                                messageId: sentOverride.message_id,
                                type: 'bet_override',
                                fromId: ctx.from.id,
                                at: Date.now(),
                                canon: Array.from(canonizeItems(parsed.items, betType)),
                                betType,
                                sessionId: playSessionId,
                                lottery: session.lottery || null
                            });
                        }
                    } catch (e) {}
                    return;
                }
                // Todos los números excedidos están ya en su tope: no queda nada
                // aplicable, así que el aviso correcto es el de "ya fue apostado a
                // su máximo permitido" y no el genérico de "excede el monto máximo".
                if (hayMaxed) {
                    await ctx.reply(maxedNoticeBlock(betType, maxedOverall, limitCheck.exceedData), getMainKeyboard(ctx));
                    return;
                }
                await ctx.reply(limitCheck.error, getMainKeyboard(ctx));
                return;
            }

            // Flujo normal: colocar la jugada
            await placeBetAndConfirm(ctx, {
                uid,
                user,
                betType,
                playSessionId,
                rawText,
                items: parsed.items,
                totalCUP,
                totalUSD,
                session
            });
            return;
        } catch (e) {
            console.error('Error procesando jugada:', e);
            await ctx.reply('❌ Ocurrió un error al procesar la jugada. Intenta de nuevo.', getMainKeyboard(ctx));
            return;
        }
    }
    if (!isAdmin(uid) && !hasAnyRole(uid)) {
        if (!!user?.support_muted) {
            await ctx.reply('⛔ Sin acceso al soporte.');
            return;
        }
        // Reenviar a todos los admins y subadmins
        const supportNotifyIds = new Set(await getSupportNotifyIds(uid));
        if (!supportUserMessages.has(uid)) supportUserMessages.set(uid, new Map());
        const notifBody = `📩 <b>Mensaje de soporte de</b> ${escapeHTML(ctx.from.first_name || 'Usuario')} (${uid}):\n\n${escapeHTML(text)}`;
        supportUserMessages.get(uid).set(ctx.message.message_id, { text, firstName: ctx.from.first_name, body: notifBody });
        for (const adminId of supportNotifyIds) {
            try {
                const sent = await bot.telegram.sendMessage(adminId, notifBody,
                    {
                        parse_mode: 'HTML',
                        reply_markup: buildSupportKeyboard(uid, { muted: false, showReply: true, userMsgId: ctx.message.message_id })
                    }
                );
                if (sent?.message_id) {
                    if (!supportNotifyMessageIds.has(uid)) supportNotifyMessageIds.set(uid, new Map());
                    if (!supportNotifyMessageIds.get(uid).has(ctx.message.message_id)) supportNotifyMessageIds.get(uid).set(ctx.message.message_id, new Map());
                    supportNotifyMessageIds.get(uid).get(ctx.message.message_id).set(adminId, sent.message_id);
                }
            } catch (e) {
                console.warn(`Error enviando soporte a admin ${adminId}:`, e.message);
            }
        }
        await ctx.reply('✅ Tu mensaje ha sido enviado al equipo de soporte. Te responderemos a la brevedad.');
        supportReplyMessageIds.set(uid, ctx.message.message_id);
        } else {
        // Si es admin/subadmin y no está en ningún flujo, el mensaje se transmite a todos los usuarios (solo super admins pueden broadcast)
        if (isAdmin(uid) && !hasActiveAdminFlow(session) && text.trim() !== '📢 Difusión') {
            await adminBroadcast(ctx, escapeHTML(text));
            await ctx.reply('✅ Mensaje enviado a todos los usuarios.', Markup.inlineKeyboard([
                Markup.button.callback('🗑 Eliminar envío', `delete_broadcast_${ctx.message.message_id}`)
            ]));
        } else {
            // Usuario con rol sin flujo → mensaje de soporte (solo a super admins)
            if (!!user?.support_muted) {
                await ctx.reply('⛔ Sin acceso al soporte.');
                return;
            }
            const supportNotifyIds2 = new Set(await getSupportNotifyIds(uid));
            if (!supportUserMessages.has(uid)) supportUserMessages.set(uid, new Map());
            const notifBody2 = `📩 <b>Mensaje de soporte de</b> ${escapeHTML(ctx.from.first_name || 'Usuario')} (${uid}):\n\n${escapeHTML(text)}`;
            supportUserMessages.get(uid).set(ctx.message.message_id, { text, firstName: ctx.from.first_name, body: notifBody2 });
            for (const adminId of supportNotifyIds2) {
                try {
                    const sent = await bot.telegram.sendMessage(adminId, notifBody2,
                    {
                        parse_mode: 'HTML',
                        reply_markup: buildSupportKeyboard(uid, { muted: false, showReply: true, userMsgId: ctx.message.message_id })
                    }
                    );
                    if (sent?.message_id) {
                        if (!supportNotifyMessageIds.has(uid)) supportNotifyMessageIds.set(uid, new Map());
                        if (!supportNotifyMessageIds.get(uid).has(ctx.message.message_id)) supportNotifyMessageIds.get(uid).set(ctx.message.message_id, new Map());
                        supportNotifyMessageIds.get(uid).get(ctx.message.message_id).set(adminId, sent.message_id);
                    }
                } catch (e) {
                    console.warn(`Error enviando soporte a admin ${adminId}:`, e.message);
                }
            }
            await ctx.reply('✅ Tu mensaje ha sido enviado al equipo de soporte. Te responderemos a la brevedad.');
            supportReplyMessageIds.set(uid, ctx.message.message_id);
        }
    }
});

// ========== MANEJADOR DE FOTOS ==========
bot.on(message('photo'), async (ctx) => {
    const uid = ctx.from.id;
    const session = ctx.session;

    if (session.awaitingDepositPhoto) {
        const photo = ctx.message.photo.pop();
        const fileId = photo.file_id;
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const response = await axios({ url: fileLink.href, responseType: 'arraybuffer' });
        const buffer = Buffer.from(response.data, 'binary');

        const method = session.depositMethod;
        const amountText = session.depositAmountText;
        const parsed = session.depositParsed;

        // Si ya tenemos monto validado, procesamos la solicitud ahora
        if (amountText && parsed && method) {
            try {
                // Mostrar la moneda en mayúsculas (ej: "1 mlc" -> "1 MLC") sin alterar el número.
                const amountDisplay = String(amountText).replace(/[a-zA-Z]+/g, (m) => m.toUpperCase());
                const request = await createDepositRequest(uid, method.id, buffer, amountText, parsed.currency);
                await ensureBotRolesCache();
                const depositNotifyIds = new Set([...ADMIN_IDS, ...botRolesCache.depositApprovers]);
                const depKey = `deposit_${request.id}`;
                const depEntries = [];
                for (const adminId of depositNotifyIds) {
                    try {
                        const sent = await bot.telegram.sendMessage(adminId,
                            `📥 <b>Nueva solicitud de DEPÓSITO</b>\n` +
                            `👤 Usuario: ${escapeHTML(ctx.from.first_name || 'Usuario')} (${userTagLink(ctx.from.username, uid)})\n` +
                            `🏦 Método: ${escapeHTML(method.name)} (${escapeHTML(method.currency)})\n` +
                            `💰 Monto: ${escapeHTML(amountDisplay)}\n` +
                            `📎 <a href="${escapeHTML(request.screenshot_url)}">Ver captura</a>\n` +
                            `🆔 Solicitud: ${escapeHTML(String(request.id))}`,
                            {
                                parse_mode: 'HTML',
                                reply_markup: Markup.inlineKeyboard([
                                    [Markup.button.callback('❌ Rechazar', `reject_deposit_${request.id}`),
                                     Markup.button.callback('✅ Aprobar', `approve_deposit_${request.id}`)]
                                ]).reply_markup
                            }
                        );
                        if (sent?.message_id) depEntries.push({ chatId: adminId, messageId: sent.message_id });
                    } catch (e) {}
                }
                if (depEntries.length > 0 && bot.pendingNotifications) bot.pendingNotifications.set(depKey, depEntries);
                await ctx.reply(`✅ <b>Solicitud de depósito enviada</b>\n💰 Monto: ${escapeHTML(amountDisplay)}\n⏳ Tu solicitud está siendo procesada. Te notificaremos cuando se acredite.\n\n\n¡Gracias por confiar en nosotros!`, { parse_mode: 'HTML' });
            } catch (e) {
                console.error(e);
                await ctx.reply('❌ Error al procesar la solicitud. Por favor, intenta más tarde o contacta a soporte.', getMainKeyboard(ctx));
            }

            delete session.awaitingDepositPhoto;
            delete session.depositMethod;
            delete session.depositPhotoBuffer;
            delete session.depositAmountText;
            delete session.depositParsed;
            return;
        }

        // Si no hay monto aún, guardamos la captura y pedimos el monto
        session.depositPhotoBuffer = buffer;
        delete session.awaitingDepositPhoto;
        session.awaitingDepositAmount = true;

        await ctx.reply('✅ Captura recibida correctamente. Ahora, por favor, envía el <b>monto transferido</b> con la moneda (ej: <code>500 CUP</code> o <code>10 USD</code>).', { parse_mode: 'HTML' });
        return;
    }

    if (isAdmin(uid) && !hasActiveAdminFlow(session)) {
        await adminBroadcast(ctx);
        await ctx.reply('✅ Contenido enviado a todos los usuarios.', Markup.inlineKeyboard([
        Markup.button.callback('🗑 Eliminar envío', `delete_broadcast_${ctx.message.message_id}`)
        ]));
        return;
    }

    await ctx.reply('No se esperaba una foto en este momento. Por favor, usa los botones del menú.', getMainKeyboard(ctx));
});

// ========== APROBAR/RECHAZAR DEPÓSITOS Y RETIROS ==========
bot.action(/approve_deposit_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'deposit_approver'))) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    try {
        const requestId = parseInt(ctx.match[1]);
        const { data: request } = await supabase
            .from('deposit_requests')
            .update({ status: 'approved', updated_at: new Date(), processed_at: new Date(), processed_by: ctx.from.id })
            .eq('id', requestId)
            .eq('status', 'pending')
            .select()
            .single();

        if (!request) {
            await ctx.answerCbQuery('Solicitud no encontrada o ya procesada', { show_alert: true });
            return;
        }

        const depositAmount = parseFloat(request.amount);
        const depositCurrency = String(request.currency || '').toUpperCase();
        if (isNaN(depositAmount) || depositAmount <= 0) {
            await ctx.answerCbQuery('Monto no válido en la solicitud', { show_alert: true });
            return;
        }

        const amountCUP = await convertToCUP(depositAmount, depositCurrency);

        const { data: user } = await supabase
            .from('users')
            .select('cup, usd, bonus_cup')
            .eq('telegram_id', request.user_id)
            .single();

        const { data: prevApproved } = await supabase
            .from('deposit_requests')
            .select('id')
            .eq('user_id', request.user_id)
            .eq('status', 'approved')
            .neq('id', requestId)
            .limit(1);

        const userCup = parseFloat(user.cup) || 0;
        const userUsd = parseFloat(user.usd) || 0;
        const hadAnyMainBalance = (userCup > 0) || (userUsd > 0);

        const isFirstDeposit = !(prevApproved && prevApproved.length > 0) && !hadAnyMainBalance;

        let bonusMovedCup = 0;

        if (depositCurrency === 'USD') {
            const newUsd = (parseFloat(user.usd) || 0) + depositAmount;
            await supabase
                .from('users')
                .update({ usd: newUsd, bonus_updated_by_admin: null, updated_at: new Date() })
                .eq('telegram_id', request.user_id);
        } else {
            const newCup = (parseFloat(user.cup) || 0) + amountCUP;
            await supabase
                .from('users')
                .update({ cup: newCup, bonus_updated_by_admin: null, updated_at: new Date() })
                .eq('telegram_id', request.user_id);
        }

        if (isFirstDeposit) {
            const bonus = parseFloat(user.bonus_cup) || 0;
            if (bonus > 0) {
                const { data: updatedUser } = await supabase
                    .from('users')
                    .select('cup')
                    .eq('telegram_id', request.user_id)
                    .single();

                const newCupAfterBonus = (parseFloat(updatedUser?.cup) || 0) + bonus;
                await supabase
                    .from('users')
                    .update({ cup: newCupAfterBonus, bonus_cup: 0, bonus_updated_by_admin: null, updated_at: new Date() })
                    .eq('telegram_id', request.user_id);

                bonusMovedCup = bonus;
            }
        }

        await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
        await ctx.reply('✅ Depósito aprobado y saldo actualizado correctamente.');
        await ctx.answerCbQuery();

        (async () => {
            try {
                await ctx.telegram.sendMessage(
                    request.user_id,
                    buildDepositApprovedMessage({
                        depositedAmountText: `${request.amount} ${String(request.currency || '').toUpperCase()}`,
                        creditedAmount: depositCurrency === 'USD' ? depositAmount : amountCUP,
                        creditedCurrency: depositCurrency === 'USD' ? 'USD' : 'CUP',
                        isPrincipal: depositCurrency !== 'USD',
                        includeUsdFollowup: depositCurrency === 'USD',
                        bonusMovedCup,
                        showBonusMovedNotice: isFirstDeposit && (parseFloat(user.bonus_cup) || 0) > 0
                    }),
                    { parse_mode: 'HTML' }
                );
            } catch (e) {}
            updatePendingNotifications(`deposit_${requestId}`, `✅ <b>Depósito #${requestId} aprobado</b> por un administrador.`, ctx.from.id);
        })();
    } catch (e) {
        console.error(e);
        try { await ctx.answerCbQuery('❌ Error al aprobar. Revisa los logs.', { show_alert: true }); } catch (e2) {}
    }
});

bot.action(/reject_deposit_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'deposit_approver'))) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    try {
        const requestId = parseInt(ctx.match[1]);
        const { data: request } = await supabase
            .from('deposit_requests')
            .update({ status: 'rejected', updated_at: new Date(), processed_at: new Date(), processed_by: ctx.from.id })
            .eq('id', requestId)
            .eq('status', 'pending')
            .select()
            .single();

        if (!request) {
            await ctx.answerCbQuery('Solicitud no encontrada o ya procesada', { show_alert: true });
            return;
        }

        await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
        await ctx.reply('❌ Depósito rechazado.');
        await ctx.answerCbQuery();

        (async () => {
            try {
                await ctx.telegram.sendMessage(
                    request.user_id,
                    `❌ <b>Depósito rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`,
                    { parse_mode: 'HTML' }
                );
            } catch (e) {}
            updatePendingNotifications(`deposit_${requestId}`, `❌ <b>Depósito #${requestId} rechazado</b> por un administrador.`, ctx.from.id);
        })();
    } catch (e) {
        console.error(e);
        try { await ctx.answerCbQuery('❌ Error al rechazar', { show_alert: true }); } catch (e2) {}
    }
});

bot.action(/approve_withdraw_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'withdraw_approver'))) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    try {
        const requestId = parseInt(ctx.match[1]);
        const { data: request } = await supabase
            .from('withdraw_requests')
            .select('*')
            .eq('id', requestId)
            .eq('status', 'pending')
            .single();

        if (!request) {
            await ctx.answerCbQuery('Solicitud no encontrada o ya procesada', { show_alert: true });
            return;
        }

        const { data: user } = await supabase
            .from('users')
            .select('cup, usd')
            .eq('telegram_id', request.user_id)
            .single();

        const amount = parseFloat(request.amount) || 0;
        // Tasa vigente al aprobar, igual que al crear la solicitud: el
        // "originalRate" anterior valoraba el saldo USD a ~1 CUP en retiros
        // MLC/TRX/USDT y daba un falso "saldo insuficiente".
        const debitPlan = await buildRealBalanceDebitPlan(user, amount, request.currency);

        if (!debitPlan.ok) {
            await ctx.reply(debitPlan.errorMessage || '❌ El usuario ya no tiene saldo suficiente para este retiro.');
            return;
        }

        await supabase
            .from('withdraw_requests')
            .update({ status: 'approved', updated_at: new Date(), processed_at: new Date(), processed_by: ctx.from.id })
            .eq('id', requestId);

        await supabase
            .from('users')
            .update({
                cup: (parseFloat(user.cup) || 0) - debitPlan.cupDebit,
                usd: (parseFloat(user.usd) || 0) - debitPlan.usdDebit,
                updated_at: new Date()
            })
            .eq('telegram_id', request.user_id);

        await ctx.telegram.sendMessage(request.user_id,
            `✅ <b>Retiro aprobado</b>\n\n` +
            `💰 Monto retirado: ${request.amount} ${String(request.currency || '').toUpperCase()}\n` +
            `💵 ${(debitPlan.cupDebit === 0 && debitPlan.usdDebit === 1) ? 'Se debitó' : 'Se debitaron'} ${debitPlan.cupDebit.toFixed(2)} CUP y ${debitPlan.usdDebit.toFixed(2)} USD de tu saldo real.\n\n` +
            `📌 En breve los fondos serán enviados a tu cuenta.`,
            { parse_mode: 'HTML' }
        );

        updatePendingNotifications(`withdraw_${requestId}`, `✅ <b>Retiro #${requestId} aprobado</b> por un administrador.`, ctx.from.id);
        try {
            await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
            await ctx.reply('✅ Retiro aprobado y saldo debitado correctamente.');
            await ctx.answerCbQuery();
        } catch (e2) {
            console.error('Error en post-aprobación de retiro:', e2.message);
            try { await ctx.answerCbQuery(); } catch (e3) {}
        }
    } catch (e) {
        console.error(e);
        try { await ctx.answerCbQuery('❌ Error al aprobar', { show_alert: true }); } catch (e2) {}
    }
});

bot.action(/reject_withdraw_(\d+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id) && !(await hasRole(ctx.from.id, 'withdraw_approver'))) {
        await ctx.answerCbQuery('⛔ No autorizado', { show_alert: true });
        return;
    }
    try {
        const requestId = parseInt(ctx.match[1]);
        const { data: request } = await supabase.from('withdraw_requests').update({ status: 'rejected', updated_at: new Date(), processed_at: new Date(), processed_by: ctx.from.id }).eq('id', requestId).eq('status', 'pending').select().single();

        if (!request) {
            await ctx.answerCbQuery('Solicitud no encontrada o ya procesada', { show_alert: true });
            return;
        }

        // Operaciones posteriores: si fallan no deben mostrar error al admin
        ctx.telegram.sendMessage(request.user_id,
            `❌ <b>Retiro rechazado</b>\n\n💰 Monto: ${parseFloat(request.amount)} ${String(request.currency || '').toUpperCase()}\n📌 Tu solicitud no pudo ser procesada. Si crees que esto es incorrecto, por favor, contáctanos para más información.`,
            { parse_mode: 'HTML' }
        ).catch(() => {});
        updatePendingNotifications(`withdraw_${requestId}`, `❌ <b>Retiro #${requestId} rechazado</b> por un administrador.`, ctx.from.id);
        ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        await ctx.reply('❌ Retiro rechazado.');
        await ctx.answerCbQuery();
    } catch (e) {
        console.error('Error al rechazar retiro (BD):', e);
    }
});

// ========== CRON JOBS ==========
async function closeExpiredSessions() {
    try {
        const now = new Date().toISOString();
        const { data: expiredSessions } = await supabase
            .from('lottery_sessions')
            .select('*')
            .eq('status', 'open')
            .lt('end_time', now);

        for (const session of expiredSessions || []) {
            await supabase
                .from('lottery_sessions')
                .update({ status: 'closed', updated_at: new Date() })
                .eq('id', session.id);

            const region = regionMap[session.lottery];
            const photoPath = getSessionImagePath(session.lottery, session.time_slot, 'closed');
            await broadcastPhotoToAllUsers(photoPath);

            // Notificación con botón de ver apuestas (solo subadmins con privilegio) - cierre automático (cron)
            await notifySessionExporters(session);
        }
    } catch (e) {
        console.error('Error cerrando sesiones:', e);
    }
}

async function openScheduledSessions() {
    try {
        const now = moment.tz(TIMEZONE);
        const today = now.format('YYYY-MM-DD');
        const currentMinutes = now.hours() * 60 + now.minutes();

        const regions = ['Florida', 'Georgia', 'Nueva York'];
        for (const lottery of regions) {
            const region = regionMap[lottery];
            const schedule = getAllowedHours(region.key);
            if (!schedule) continue;

            for (const slot of schedule.slots) {
                const startMinutes = slot.start * 60;
                if (currentMinutes >= startMinutes && currentMinutes < startMinutes + 5) {
                    const { data: existing } = await supabase
                        .from('lottery_sessions')
                        .select('id')
                        .eq('lottery', lottery)
                        .eq('date', today)
                        .eq('time_slot', slot.name)
                        .maybeSingle();

                    if (!existing) {
                        const endTime = getEndTimeFromSlot(lottery, slot.name);
                        if (endTime) {
                            await supabase
                                .from('lottery_sessions')
                                .insert({
                                    lottery,
                                    date: today,
                                    time_slot: slot.name,
                                    status: 'open',
                                    end_time: endTime.toISOString()
                                });

                            const photoPath = getSessionImagePath(lottery, slot.name, 'open');
                            await broadcastPhotoToAllUsers(photoPath);
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error('Error abriendo sesiones:', e);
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

function formatHour12(hourDecimal) {
    const totalMinutes = Math.round(hourDecimal * 60);
    const h = Math.floor(totalMinutes / 60) % 12 || 12; // 0 => 12
    const m = totalMinutes % 60;
    const ampm = totalMinutes < 720 ? 'AM' : 'PM';
    return `${h}:${m.toString().padStart(2, '0')} ${ampm}`;
}

async function withdrawNotifications() {
    const now = moment.tz(TIMEZONE);
    const currentHour = now.hour();
    const currentMinute = now.minute();
    const start = await getWithdrawTimeStart();
    const end   = await getWithdrawTimeEnd();

    const startHour = Math.floor(start);
    const startMinute = Math.round((start - startHour) * 60);
    const endHour   = Math.floor(end);
    const endMinute = Math.round((end - endHour) * 60);

    // --- El horario programado siempre se ejecuta: al llegar start/end se limpia cualquier override ---
    const startStr = formatHour12(start);
    const endStr   = formatHour12(end);

    // ✅ 1. APERTURA programada: notificar y limpiar cualquier override manual
    if (currentHour === startHour && currentMinute === startMinute) {
        const { data: overrideBefore } = await supabase
            .from('app_config')
            .select('value')
            .eq('key', 'withdraw_manual_override')
            .single();
        const wasManualOpen = (overrideBefore?.value || 'none') === 'open';

        await supabase
            .from('app_config')
            .upsert({ key: 'withdraw_manual_override', value: 'none' }, { onConflict: 'key' });
        await clearManualOverrideExpiry();

        // No enviar notificación si ya estaba abierto manualmente
        if (!wasManualOpen) {
            await broadcastToAllUsers(
                `⏰ <b>Horario de Retiros ABIERTO</b>\n\n` +
                `Ya puedes solicitar tus retiros de ${startStr} a ${endStr} (hora Cuba).\n` +
                `Puedes retirar en CUP, USD, USDT, TRX o MLC según los métodos disponibles.`
            );
        }
    }

    // ✅ 2. CIERRE programado: notificar y limpiar cualquier override manual
    if (currentHour === endHour && currentMinute === endMinute) {
        await supabase
            .from('app_config')
            .upsert({ key: 'withdraw_manual_override', value: 'none' }, { onConflict: 'key' });
        await clearManualOverrideExpiry();

        const { data: changedFlag } = await supabase
            .from('app_config')
            .select('value')
            .eq('key', 'withdraw_schedule_changed')
            .single();
        const isChanged = changedFlag?.value === 'true';

        const nowForMessage = moment.tz(TIMEZONE);
        const todayStart = nowForMessage.clone().startOf('day').add(start, 'hours');
        const nextOpeningIsToday = nowForMessage.isBefore(todayStart);
        const openingDayStr = nextOpeningIsToday ? 'hoy' : 'mañana';

        let message;
        if (isChanged) {
            message = `⏰ <b>Horario de Retiros CERRADO</b>\n\n` +
                `La ventana de retiros ha finalizado. Vuelve ${openingDayStr} en su nuevo horario de ${startStr} a ${endStr} (hora Cuba).`;
        } else {
            message = `⏰ <b>Horario de Retiros CERRADO</b>\n\n` +
                `La ventana de retiros ha finalizado. Vuelve mañana de ${startStr} a ${endStr} (hora Cuba).`;
        }
        // Siempre limpiar la bandera después del cierre programado
        await supabase
            .from('app_config')
            .upsert({ key: 'withdraw_schedule_changed', value: 'false' }, { onConflict: 'key' });

        await broadcastToAllUsers(message);
    }
}

cron.schedule('* * * * *', async () => {
    try {
        await closeExpiredSessions();
        await openScheduledSessions();
        await autoPublishWinningResults();
        await withdrawNotifications();
    } catch (e) {
        console.error('Error en cron job:', e);
    }
}, { timezone: TIMEZONE });

// Cron 00:00 - Reporte diario "Jugadas del día" a superadmins y session_exporters
cron.schedule('0 0 * * *', () => {
    notifyDailyBetsReport().catch(e => console.error('Error en cron de jugadas del día:', e?.message || e));
}, { timezone: TIMEZONE });

// Cron 7:31 AM - Colectar tasas desde Telegram @eltoquecom (SIN broadcast)
cron.schedule('31 7 * * *', async () => {
    try {
        console.log('[Tasas 7:31] Colectando tasas desde Telegram @eltoquecom...');
        const rates = await fetchTelegramRates();
        const collected = { usd: false, mlc: false, usdt: false, trx: false };
        if (rates && (rates.usd != null || rates.mlc != null)) {
            if (rates.usd != null) { await setExchangeRateUSD(rates.usd); collected.usd = true; }
            if (rates.mlc != null) { await setExchangeRateMLC(rates.mlc); collected.mlc = true; }
            console.log(`[Tasas 7:31] Tasas de Telegram guardadas: USD=${rates.usd}, MLC=${rates.mlc}`);
        } else {
            console.warn('[Tasas 7:31] Telegram no devolvio tasas. Se intentara obtener todo de ElToque a las 8:00.');
        }
        try {
            const ocrRates = await fetchOCRRatesFromImage();
            if (ocrRates && (ocrRates.usdt != null || ocrRates.trx != null)) {
                if (ocrRates.usdt != null) { await setExchangeRateUSDT(ocrRates.usdt); collected.usdt = true; }
                if (ocrRates.trx != null) { await setExchangeRateTRX(ocrRates.trx); collected.trx = true; }
                console.log(`[Tasas 7:31] OCR guardado: USDT=${ocrRates.usdt}, TRX=${ocrRates.trx}`);
            } else {
                console.warn('[Tasas 7:31] OCR no devolvio USDT/TRX. Se intentaran obtener de ElToque a las 8:00.');
            }
        } catch (ocrErr) {
            console.error('[Tasas 7:31] Error en OCR:', ocrErr.message);
        }
        // Guardar qué monedas se colectaron (para que el cron de 8:00 lo lea por moneda)
        await supabase
            .from('app_config')
            .upsert({ key: 'telegram_731', value: JSON.stringify({ ...collected, timestamp: new Date().toISOString() }) }, { onConflict: 'key' });
    } catch (e) {
        console.error('[Tasas 7:31] Error:', e.message);
    }
}, { timezone: TIMEZONE });

// Cron diario 8:00 AM - Completar tasas desde ElToque (USDT, TRX) y broadcast
cron.schedule('0 8 * * *', async () => {
    try {
        console.log('[Tasas 8:00] Ejecutando actualización diaria de tasas...');

        const now = moment().tz(TIMEZONE);
        const dateStr = now.format('DD/MM/YYYY');
        const timeStr = now.format('h:mm A');

        // 1) Leer tasas actuales de la DB (pueden venir del cron de 7:31 si Telegram funcionó)
        const dbRates = await getExchangeRates();

        // 2) Fetch ElToque (fallback de todo si el cron de 7:31 no colectó alguna moneda)
        let elToqueRates = null;
        try {
            elToqueRates = await fetchElToqueRates();
        } catch (e) {
            console.error('[Tasas 8:00] ElToque fetch error:', e.message);
        }

        // 3) Determinar qué monedas colectó el cron de 7:31 (solo si el flag es de HOY, no de ayer)
        let tgCollected = {};
        try {
            const { data: tgFlag } = await supabase
                .from('app_config')
                .select('value')
                .eq('key', 'telegram_731')
                .single();
            if (tgFlag) tgCollected = JSON.parse(tgFlag.value);
        } catch (e) {
            console.error('[Tasas 8:00] No se pudo leer flag telegram_731:', e.message);
        }
        const flagIsToday = !!tgCollected.timestamp &&
            moment(tgCollected.timestamp).tz(TIMEZONE).format('YYYY-MM-DD') === now.format('YYYY-MM-DD');
        const tgUsdOk = flagIsToday && !!tgCollected.usd;
        const tgMlcOk = flagIsToday && !!tgCollected.mlc;
        const tgUsdtOk = flagIsToday && !!tgCollected.usdt;
        const tgTrxOk = flagIsToday && !!tgCollected.trx;
        if (!flagIsToday) {
            console.warn('[Tasas 8:00] El flag de 7:31 no es de hoy. Todas las tasas se toman de ElToque/DB.');
        }

        // 4) Combinar: Telegram 7:31 (si es de hoy), si no ElToque, si no DB
        const rates = {};
        rates.usd = tgUsdOk ? dbRates.rate : (elToqueRates?.usd != null ? elToqueRates.usd : dbRates.rate);
        rates.mlc = tgMlcOk ? dbRates.rate_mlc : (elToqueRates?.mlc != null ? elToqueRates.mlc : dbRates.rate_mlc);
        rates.usdt = tgUsdtOk ? dbRates.rate_usdt : (elToqueRates?.usdt != null ? elToqueRates.usdt : dbRates.rate_usdt);
        rates.trx = tgTrxOk ? dbRates.rate_trx : (elToqueRates?.trx != null ? elToqueRates.trx : dbRates.rate_trx);
        console.log(`[Tasas 8:00] Fuentes → USD: ${tgUsdOk ? 'Telegram 7:31' : (elToqueRates?.usd != null ? 'ElToque' : 'DB')}, MLC: ${tgMlcOk ? 'Telegram 7:31' : (elToqueRates?.mlc != null ? 'ElToque' : 'DB')}, USDT: ${tgUsdtOk ? 'Telegram 7:31' : (elToqueRates?.usdt != null ? 'ElToque' : 'DB')}, TRX: ${tgTrxOk ? 'Telegram 7:31' : (elToqueRates?.trx != null ? 'ElToque' : 'DB')}`);

        console.log(`[Tasas 8:00] Tasas finales → USD: ${rates.usd}, MLC: ${rates.mlc}, USDT: ${rates.usdt}, TRX: ${rates.trx}`);
        const fetchOk = rates.usd != null || rates.mlc != null || rates.usdt != null || rates.trx != null;

        if (fetchOk) {
            if (rates.usd != null) await setExchangeRateUSD(rates.usd);
            if (rates.mlc != null) await setExchangeRateMLC(rates.mlc);
            if (rates.usdt != null) await setExchangeRateUSDT(rates.usdt);
            if (rates.trx != null) await setExchangeRateTRX(rates.trx);

            console.log(`[Tasas 8:00] Tasas actualizadas: USD=${rates.usd}, MLC=${rates.mlc}, USDT=${rates.usdt}, TRX=${rates.trx}`);

            await updateDepositMinimums();
        } else {
            console.error('[Tasas 8:00] No se pudieron obtener tasas nuevas. Usando tasas actuales de la BD.');
        }

        // 5) Broadcast con tasas de la DB (ya actualizadas)
        const currentRates = await getExchangeRates();

        const prev = bot.lastBroadcastRates;
        const lines = [
            '💹 Tasas de Cambio del Día',
            `🕐 ${fetchOk ? 'Actualizado en tiempo real' : 'Últimas tasas disponibles'}:`,
            `📅 ${dateStr} ${timeStr}`,
            'Fuente: eltoque.com',
            '',
            'Mercado Informal',
        ];

        lines.push(`💵 USD: ${currentRates.rate.toFixed(2)} CUP${formatRateDelta(prev ? currentRates.rate - prev.rate : null)}`);
        lines.push(`🪙 USDT: ${currentRates.rate_usdt.toFixed(2)} CUP${formatRateDelta(prev ? currentRates.rate_usdt - prev.rate_usdt : null)}`);
        lines.push(`🪙 TRX: ${currentRates.rate_trx.toFixed(2)} CUP${formatRateDelta(prev ? currentRates.rate_trx - prev.rate_trx : null)}`);
        lines.push(`🏦 MLC: ${currentRates.rate_mlc.toFixed(2)} CUP${formatRateDelta(prev ? currentRates.rate_mlc - prev.rate_mlc : null)}`);

        lines.push('');
        lines.push(`📊 Tasas ${fetchOk ? 'actualizadas' :'vigentes'}.`);
        lines.push('');
        lines.push('🔄 ¡Listo para tus transacciones!');

        const message = lines.join('\n');
        await broadcastToAllUsers(message);
        console.log(`[Tasas 8:00] Broadcast enviado correctamente (${fetchOk ? 'tasas nuevas' : 'tasas vigentes'}).`);

        bot.lastBroadcastRates = {
            rate: currentRates.rate,
            rate_usdt: currentRates.rate_usdt,
            rate_trx: currentRates.rate_trx,
            rate_mlc: currentRates.rate_mlc
        };
    } catch (e) {
        console.error('[Tasas 8:00] Error en cron 8:00 AM:', e.message);
    }
}, { timezone: TIMEZONE });

//----------Cambios hechos por Luis David -----------//
// Para q el admin pueda mandar multimedia y editar mensajes
bot.on(
    ['photo', 'audio', 'voice', 'video', 'document', 'animation', 'video_note', 'sticker'].map(type => message(type)),
    async (ctx, next) => {
        const uid = ctx.from.id;
        const session = ctx.session;
        // Si está en el flujo de depósito y es una foto, se procesa aparte
        if (session.awaitingDepositPhoto && ctx.message?.photo) return next();
        
        // Si es admin y no está en otro flujo -> difundir
        if (isAdmin(uid) && !hasActiveAdminFlow(session)) {
            await adminBroadcast(ctx);
            await ctx.reply('✅ Contenido enviado a todos los usuarios.', Markup.inlineKeyboard([
                Markup.button.callback('🗑 Eliminar envío', `delete_broadcast_${ctx.message.message_id}`)
            ]));
            return;
        }
        if (!ctx.message?.photo) {
            await ctx.reply('No se esperaba este tipo de contenido. Por favor, usa los botones del menú.', getMainKeyboard(ctx));
        }
    }
);

bot.on('edited_message', async (ctx) => {
    const uid = ctx.from.id;
    if (!isAdmin(uid)) return;

    const originalId = ctx.editedMessage.message_id;
    const recipients = broadcastMap.get(originalId);
    if (!recipients || recipients.length === 0) return;

    for (const { chat_id, message_id } of recipients) {
        try {
            if (ctx.editedMessage.text) {
                await bot.telegram.editMessageText(chat_id, message_id, null,
                    ctx.editedMessage.text,
                    { parse_mode: 'HTML' }
                );
            } else if (ctx.editedMessage.caption) {
                await bot.telegram.editMessageCaption(chat_id, message_id, null,
                    ctx.editedMessage.caption,
                    { parse_mode: 'HTML' }
                );
            }
            // Para otros tipos (fotos, videos) no se puede editar, solo reenviar nuevo
        } catch (e) {
            console.warn(`No se pudo editar en chat ${chat_id}:`, e.message);
        }
    }
    console.log(`[Broadcast Edit] Editado en ${recipients.length} usuarios.`);
});

// ========== ACTUALIZAR NOTIFICACIONES PENDIENTES (reflejar decisión web ↔ bot) ==========
// `excludeChatId`: si se indica, no se edita la notificación de ese admin
// (p. ej. el que acaba de ejecutar la acción, para que no le llegue el aviso).
async function updatePendingNotifications(key, statusText, excludeChatId) {
    const entries = bot.pendingNotifications?.get(key);
    if (!entries) return;
    for (const { chatId, messageId } of entries) {
        if (excludeChatId != null && Number(chatId) === Number(excludeChatId)) continue;
        try {
            await bot.telegram.editMessageText(chatId, messageId, undefined, statusText, {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [] }
            });
        } catch (e) {}
    }
    bot.pendingNotifications?.delete(key);
}

// Exponer funciones para que backend.js pueda refrescar el caché al asignar roles
bot.refreshBotRolesCache = refreshBotRolesCache;

// Exponer la cascada de mute de soporte para que backend.js pueda sincronizar en
// tiempo real las notificaciones de soporte cuando cambia el estado desde la web.
bot.cascadeSupportMuteUi = cascadeSupportMuteUi;

// Exponer el aplicador de silencio para que backend.js registre la fecha/hora del
// último silencio con la misma lógica (y el mismo fallback) que usa el teclado.
bot.setSupportMute = setSupportMute;

// Capturar errores no manejados en handlers del bot para evitar que crasheen el proceso
bot.catch((err) => {
    console.error('[bot.catch] Error no manejado en handler del bot:', err?.message || err);
    if (err?.stack) console.error(err.stack);
});

module.exports = bot;
