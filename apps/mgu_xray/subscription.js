'use strict';

const https = require('https');
const net = require('net');
const URL = require('url').URL;
const { parse } = require('./profile');

const LIMIT = 48;
const MAX_BODY = 512 * 1024;
const MAX_HEADERS = 4096;
const MAX_REDIRECTS = 3;
const BLOCKED_HEADERS = new Set([
    'accept-encoding', 'connection', 'content-length', 'expect', 'host', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function subscriptionUrl(value) {
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 4096) {
        throw new Error('Ссылка подписки слишком длинная.');
    }
    const link = value.trim().replace(/^happ:\/\/add\//i, '');
    let url;
    try { url = new URL(link); } catch (_) { throw new Error('Укажите HTTPS-ссылку на подписку.'); }
    if (!/^https:\/\//i.test(link) || url.protocol !== 'https:' || !url.hostname ||
        url.username || url.password || url.hash || /[\s\x00-\x1f]/.test(link)) {
        throw new Error('Укажите HTTPS-ссылку на подписку.');
    }
    return url;
}

function subscriptionHeaders(text) {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_HEADERS) {
        throw new Error('Слишком много заголовков подписки.');
    }
    const values = Object.create(null);
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    if (lines.length > 24) throw new Error('Не больше 24 заголовков подписки.');
    for (const line of lines) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (colon < 1 || !/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) ||
            !/^[\x20-\x7e]{1,1024}$/.test(value) || name in values || BLOCKED_HEADERS.has(name)) {
            throw new Error('Введите заголовки по одному на строку в формате «Имя: значение».');
        }
        values[name] = value;
    }
    return values;
}

function subscriptionProfiles(body) {
    let list = body.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!list.includes('://')) {
        const encoded = list.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
        if (/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) && encoded.length % 4 !== 1) {
            list = Buffer.from(encoded, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
        }
    }
    const profiles = new Map();
    for (const line of list.split(/\r?\n/)) {
        if (!line.trim().startsWith('vless://')) continue;
        try {
            const profile = parse(line);
            if (!profiles.has(profile.id)) profiles.set(profile.id, profile.link);
            if (profiles.size >= LIMIT) break;
        } catch (_) { /* A subscription can list servers using several transports or protocols. */ }
    }
    if (!profiles.size) throw new Error('В подписке нет поддерживаемых серверов VLESS + REALITY.');
    return Array.from(profiles.values());
}

function publicIPv4(address) {
    if (net.isIP(address) !== 4) return false;
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && c <= 2))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113) || (a === 160 && [46, 48, 50].includes(b)));
}

function request(url, address, headers, lease) {
    return new Promise((resolve, reject) => {
        let response;
        let done = false;
        const finish = (error, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (error) {
                if (response) response.destroy();
                req.destroy();
                reject(error);
            } else resolve(value);
        };
        const req = https.get({
            hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search,
            headers, agent: false, localAddress: lease.ip, rejectUnauthorized: true,
            lookup: (hostname, options, callback) => callback(null, address, 4),
        }, (res) => {
            response = res;
            const code = res.statusCode;
            if (/^(301|302|303|307|308)$/.test(String(code)) && res.headers.location) {
                res.destroy();
                return finish(null, { location: res.headers.location });
            }
            if (res.headers['x-hwid-max-devices-reached'] === 'true' || res.headers['x-hwid-max-devices-reached'] === '1') {
                return finish(new Error('Провайдер сообщил о лимите устройств для подписки.'));
            }
            if (res.headers['x-hwid-not-supported'] === 'true' || res.headers['x-hwid-not-supported'] === '1') {
                return finish(new Error('Провайдер запросил идентификатор устройства. Проверьте X-HWID и другие заголовки.'));
            }
            if (code !== 200) return finish(new Error('Сервер подписки вернул HTTP ' + code + '.'));
            if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
                return finish(new Error('Сервер прислал сжатую подписку вместо списка ссылок.'));
            }
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_BODY) finish(new Error('Список подписки слишком большой.'));
                else chunks.push(chunk);
            });
            res.once('end', () => finish(null, { body: Buffer.concat(chunks) }));
            res.once('aborted', () => finish(new Error('Сервер прервал загрузку подписки.')));
            res.once('error', () => finish(new Error('Не удалось скачать подписку.')));
        });
        const timer = setTimeout(() => finish(new Error('Сервер подписки не ответил вовремя.')), 12000);
        req.once('error', () => finish(new Error('HTTPS-подключение к серверу подписки не удалось.')));
    });
}

async function fetchSubscription(settings, lease, resolveAddress) {
    let url = subscriptionUrl(settings.url);
    const headers = Object.assign(Object.create(null), {
        'user-agent': 'MGU-Reality', accept: 'text/plain, */*;q=0.1', 'accept-encoding': 'identity',
    }, subscriptionHeaders(settings.headers));
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
        const address = await resolveAddress(url.hostname, lease.dns);
        if (!publicIPv4(address)) throw new Error('Подписка должна быть на общедоступном HTTPS-сервере.');
        const result = await request(url, address, headers, lease);
        if (!result.location) return subscriptionProfiles(result.body);
        const next = new URL(result.location, url);
        if (next.origin !== url.origin) throw new Error('Подписка перенаправляет на другой домен. Вставьте конечную HTTPS-ссылку.');
        url = subscriptionUrl(next.href);
    }
    throw new Error('Слишком много перенаправлений подписки.');
}

module.exports = { LIMIT, fetchSubscription, subscriptionUrl, subscriptionHeaders, subscriptionProfiles, publicIPv4 };
