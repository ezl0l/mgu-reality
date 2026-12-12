'use strict';

const net = require('net');
const { domainToASCII } = require('url');

const MODES = ['selected', 'except-ru', 'all'];
const LABELS = { selected: 'Только выбранное', 'except-ru': 'Всё кроме РФ', all: 'Всё через VPN' };
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseList(value) {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('Список правил слишком длинный.');
    const entries = Array.from(new Set(value.toLowerCase().split(/[\s,;]+/).filter(Boolean)));
    if (entries.length > 80) throw new Error('Не больше 80 адресов.');
    return entries.map((entry) => {
        const parts = entry.split('/');
        const family = net.isIP(parts[0]);
        if (family && (parts.length === 1 || (parts.length === 2 && /^\d{1,3}$/.test(parts[1]) &&
            Number(parts[1]) <= (family === 4 ? 32 : 128)))) return entry;
        const domain = domainToASCII(entry.replace(/^\*?\./, ''));
        if (!DOMAIN.test(domain) || /[/?:@#]/.test(entry)) throw new Error('Укажите домен, IP или CIDR. По одному на строку.');
        return domain;
    });
}

function routing(mode, entries) {
    const rule = (values, tag) => Object.assign({ type: 'field', outboundTag: tag }, values);
    const rules = [
        rule({ inboundTag: ['uplink-dns'] }, 'direct'),
        rule({ inboundTag: ['tunnel-check'] }, 'tunnel'),
        rule({ domain: ['full:localhost', 'domain:local', 'domain:internal'] }, 'deny'),
        rule({ ip: ['geoip:private'] }, 'deny'),
    ];
    if (mode === 'except-ru') {
        rules.push(rule({ domain: ['domain:ru', 'domain:su', 'domain:xn--p1ai'] }, 'direct'));
        rules.push(rule({ ip: ['geoip:ru'] }, 'direct'));
    }
    const ips = entries.filter((entry) => net.isIP(entry.split('/')[0]));
    const domains = entries.filter((entry) => !net.isIP(entry.split('/')[0]));
    if (mode === 'selected') {
        if (domains.length) rules.push(rule({ domain: domains.map((domain) => 'domain:' + domain) }, 'tunnel'));
        if (ips.length) rules.push(rule({ ip: ips }, 'tunnel'));
        rules.push(rule({ network: 'tcp,udp' }, 'direct'));
    }
    return { domainStrategy: mode === 'all' ? 'AsIs' : 'IPOnDemand', rules };
}

module.exports = { MODES, LABELS, parseList, routing };
