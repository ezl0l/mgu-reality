'use strict';

const net = require('net');
const URL = require('url').URL;
const crypto = require('crypto');
const { routing } = require('./routing');

const SOCKS_PORT = 17890;
const HTTP_PORT = 17891;
const CHECK_PORT = 17892;
const MAX_LINK = 4096;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parse(link) {
    if (typeof link !== 'string' || Buffer.byteLength(link, 'utf8') > MAX_LINK) {
        throw new Error('Вставьте одну ссылку vless://.');
    }
    link = link.trim().replace(/^vless\\:/, 'vless:');
    if (!/^vless:\/\//.test(link) || /[\s\x00-\x1f]/.test(link)) {
        throw new Error('Вставьте одну ссылку vless://.');
    }
    let url;
    try { url = new URL(link); } catch (_) { throw new Error('Ссылка VLESS не читается.'); }
    const query = url.searchParams;
    const required = new Set(['type', 'security', 'encryption', 'flow', 'sni', 'pbk', 'sid', 'fp', 'spx',
        'headerType', 'path', 'host', 'mode', 'serviceName', 'authority', 'alpn', 'pqv', 'node_id', 'mantaray-routing']);
    for (const [key, value] of query.entries()) {
        if (!required.has(key) && value) throw new Error('Ссылка содержит неподдерживаемые параметры.');
        if (query.getAll(key).length > 1 || /[\x00-\x1f\x7f]/.test(value)) {
            throw new Error('В ссылке есть неоднозначные параметры.');
        }
    }
    const address = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = url.port ? Number(url.port) : 443;
    const user = url.username;
    if (!UUID.test(user) || url.password || (url.pathname && url.pathname !== '/') ||
        (!net.isIP(address) && !DOMAIN.test(address)) || port < 1 || port > 65535) {
        throw new Error('Проверьте UUID, адрес и порт сервера.');
    }
    if (query.get('security') !== 'reality' || (query.get('encryption') || 'none') !== 'none') {
        throw new Error('Поддерживается VLESS с REALITY и encryption=none.');
    }
    const sni = query.get('sni') || '';
    const publicKey = query.get('pbk') || '';
    const shortId = query.get('sid') || '';
    const fingerprint = query.get('fp') || 'chrome';
    if (!DOMAIN.test(sni) || net.isIP(sni) || !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
        !/^(?:[a-f0-9]{2}){0,8}$/i.test(shortId) || !/^[a-z0-9_-]{1,32}$/i.test(fingerprint)) {
        throw new Error('Проверьте SNI, публичный ключ REALITY и Short ID.');
    }
    const network = (query.get('type') || 'tcp').replace(/^tcp$/, 'raw');
    const flow = query.get('flow') || '';
    if (!['raw', 'xhttp', 'grpc'].includes(network) || !['', 'xtls-rprx-vision'].includes(flow) ||
        (flow && network !== 'raw') || (query.get('headerType') || 'none') !== 'none' || query.get('alpn')) {
        throw new Error('Этот транспорт или режим XTLS пока не поддерживается.');
    }
    const stream = { network, security: 'reality', realitySettings: {
        serverName: sni, fingerprint, password: publicKey, shortId, spiderX: query.get('spx') || '',
    } };
    if (query.get('pqv')) stream.realitySettings.mldsa65Verify = query.get('pqv');
    if (network === 'xhttp') {
        const mode = query.get('mode') || 'auto';
        const path = query.get('path') || '/';
        const host = query.get('host') || '';
        if (!['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode) ||
            !path.startsWith('/') || (host && !DOMAIN.test(host))) throw new Error('Проверьте параметры XHTTP.');
        stream.xhttpSettings = { mode, path, host };
    }
    if (network === 'grpc') {
        const serviceName = query.get('serviceName') || '';
        const mode = query.get('mode') || 'gun';
        const authority = query.get('authority') || '';
        if (!/^[\w./-]{0,192}$/.test(serviceName) || !['gun', 'multi'].includes(mode) ||
            (authority && !DOMAIN.test(authority))) throw new Error('Проверьте параметры gRPC.');
        stream.grpcSettings = { serviceName, multiMode: mode === 'multi', authority };
    }
    let name = '';
    try { name = decodeURIComponent(url.hash.slice(1)); } catch (_) { /* use host */ }
    name = name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 48) || address;
    const outbound = { protocol: 'vless', settings: {
        address, port, id: user.toLowerCase(), encryption: 'none', flow,
    }, streamSettings: stream };
    const id = crypto.createHash('sha256').update(JSON.stringify(outbound)).digest('hex').slice(0, 24);
    return { id, name, address, port, network, link, outbound };
}

function xrayConfig(profile, resolvedAddress, dnsServers, mode, entries, checkPassword) {
    const outbound = Object.assign({}, profile.outbound, {
        tag: 'tunnel',
        settings: Object.assign({}, profile.outbound.settings, { address: resolvedAddress || profile.address }),
    });
    return {
        log: { loglevel: 'none' },
        inbounds: [
            { listen: '127.0.0.1', port: SOCKS_PORT, protocol: 'socks', settings: { udp: false } },
            { listen: '127.0.0.1', port: HTTP_PORT, protocol: 'http' },
            { listen: '127.0.0.1', port: CHECK_PORT, protocol: 'http', tag: 'tunnel-check',
                settings: { accounts: [{ user: 'check', pass: checkPassword }] } },
        ],
        outbounds: [outbound,
            { protocol: 'freedom', tag: 'direct', streamSettings: { sockopt: { domainStrategy: 'UseIP' } } },
            { protocol: 'blackhole', tag: 'deny' },
        ],
        dns: { servers: dnsServers, queryStrategy: 'UseIPv4', tag: 'uplink-dns' },
        routing: routing(mode, entries),
    };
}

module.exports = { parse, xrayConfig, SOCKS_PORT, HTTP_PORT, CHECK_PORT, MAX_LINK };
