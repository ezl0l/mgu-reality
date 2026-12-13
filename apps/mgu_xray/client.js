'use strict';

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const net = require('net');
const path = require('path');
const spawn = require('child_process').spawn;
const { parse, xrayConfig } = require('./profile');
const { MODES, parseList } = require('./routing');
const { Pairing } = require('./pair');
const { proxyLatency } = require('./check');
const prepareRuntime = require('./runtime-exec');
const { LIMIT: SUBSCRIPTION_LIMIT, fetchSubscription, subscriptionUrl, subscriptionHeaders } = require('./subscription');

const LIMIT = 8;
const RETRY_MS = 8000;

function defaults() {
    return { selected: null, links: [], mode: 'all', routes: [], resume: false, desired: false, subscription: null };
}

function profilesFor(config) {
    const links = config.links.concat(config.subscription ? config.subscription.links : []);
    const unique = new Map();
    for (const link of links) {
        const profile = parse(link);
        if (!unique.has(profile.id)) unique.set(profile.id, profile);
    }
    return Array.from(unique.values());
}

function read(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function resolveAddress(address, servers) {
    if (net.isIP(address)) return Promise.resolve(address);
    return new Promise((resolve, reject) => {
        if (!servers.length) return reject(new Error('Нет DNS в mgu-uplink.'));
        const resolver = new dns.Resolver();
        resolver.setServers(servers);
        const timer = setTimeout(() => {
            reject(new Error('DNS сервера не ответил.'));
            resolver.cancel();
        }, 5000);
        resolver.resolve4(address, (error, addresses) => {
            clearTimeout(timer);
            if (error || !addresses.length) reject(new Error('Не удалось найти сервер через DNS uplink.'));
            else resolve(addresses[0]);
        });
    });
}

class Client {
    constructor(dataDir, options) {
        this.file = path.join(dataDir, 'mgu-xray-profiles.json');
        const binary = options && options.binary;
        this.runtime = binary ? { binary, launcher: null } : null;
        this.assets = binary ? path.dirname(binary) : __dirname;
        this.lease = options && options.lease || '/run/mgu-uplink/lease.json';
        this.demo = Boolean(options && options.demo);
        this.config = defaults();
        this.status = 'offline';
        this.message = '';
        this.pending = null;
        this.process = null;
        this.generation = 0;
        this.retryAt = 0;
        this.latency = null;
        this.checking = false;
        this.subscriptionMessage = '';
        this.refreshing = false;
        this.pair = new Pairing((payload) => this.stage(payload));
        try {
            const saved = read(this.file);
            const links = saved.links.slice(0, LIMIT).map((link) => parse(link).link);
            const stored = saved.subscription;
            const subscription = stored ? { url: subscriptionUrl(stored.url).href,
                headers: stored.headers || '', links: stored.links.slice(0, SUBSCRIPTION_LIMIT).map((link) => parse(link).link),
                requested: stored.requested === true } : null;
            const profiles = profilesFor({ links, subscription });
            this.config = {
                selected: profiles.some((p) => p.id === saved.selected) ? saved.selected : (profiles[0] || {}).id || null,
                links,
                mode: MODES.includes(saved.mode) ? saved.mode : 'all',
                routes: parseList((saved.routes || []).join('\n')),
                resume: saved.resume === true,
                desired: saved.resume === true && saved.desired === true,
                subscription,
            };
        } catch (error) {
            if (error.code !== 'ENOENT') this.message = 'Не удалось прочитать сохранённые профили.';
        }
        this.profiles = profilesFor(this.config);
    }

    start() {
        this.tick();
        this.timer = setInterval(() => this.tick(), 2000);
        this.timer.unref();
        return this;
    }

    close() {
        clearInterval(this.timer);
        this.cancelPair();
        this.stopChild();
    }

    save(update) {
        const value = Object.assign({}, this.config, update);
        const profiles = profilesFor(value);
        if (!profiles.some((profile) => profile.id === value.selected)) value.selected = (profiles[0] || {}).id || null;
        if (!value.selected) value.desired = false;
        const temp = this.file + '.' + crypto.randomBytes(6).toString('hex');
        try {
            fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temp, this.file);
        } catch (_) {
            try { fs.unlinkSync(temp); } catch (_) { /* no temp file */ }
            throw new Error('Не удалось сохранить настройки.');
        }
        this.config = value;
        this.profiles = profiles;
    }

    selected() { return this.profiles.find((profile) => profile.id === this.config.selected); }

    stage(payload) {
        if (!payload || typeof payload.link !== 'string') throw new Error('Не удалось прочитать данные.');
        const isSubscription = /^(https:\/\/|happ:\/\/add\/)/i.test(payload.link);
        const profile = payload.link && !isSubscription ? parse(payload.link) : null;
        let subscription = null;
        if (isSubscription) {
            const url = subscriptionUrl(payload.link);
            const headers = payload.headers === undefined ? '' : payload.headers;
            subscriptionHeaders(headers);
            subscription = { url: url.href, hostname: url.hostname, headers };
        }
        const routes = payload.routes === undefined ? null : parseList(payload.routes);
        if (!profile && !routes && !subscription) throw new Error('Нет изменений для импорта.');
        if (profile && this.config.links.length >= LIMIT && !this.isManual(profile.id)) {
            throw new Error('Удалите один из 8 сохранённых профилей.');
        }
        this.pending = { profile, routes, subscription };
    }

    cancelPair() {
        this.pending = null;
        this.pair.close();
    }

    async openPair() {
        this.cancelPair();
        await (this.demo ? this.pair.open('127.0.0.1') : this.pair.open());
    }

    acceptPair() {
        const item = this.pending;
        if (!item || !this.pair.session || Date.now() >= this.pair.session.expires) return this.cancelPair();
        const update = {};
        if (item.profile) {
            update.links = this.config.links.filter((link) => parse(link).id !== item.profile.id).concat(item.profile.link);
            update.selected = this.config.selected || item.profile.id;
        }
        if (item.subscription) update.subscription = { url: item.subscription.url, headers: item.subscription.headers,
            links: this.config.subscription ? this.config.subscription.links : [], requested: true };
        if (item.routes !== null) update.routes = item.routes;
        this.save(update);
        this.cancelPair();
        this.restart();
    }

    select(id) {
        if (id === this.config.selected || !this.profiles.some((profile) => profile.id === id)) return;
        this.save({ selected: id });
        this.restart();
    }

    remove(id) {
        const selected = this.config.selected;
        this.save({ links: this.config.links.filter((link) => parse(link).id !== id) });
        if (selected !== this.config.selected) this.restart();
    }

    isManual(id) { return this.config.links.some((link) => parse(link).id === id); }

    removeSubscription() {
        const selected = this.config.selected;
        this.save({ subscription: null });
        this.subscriptionMessage = '';
        if (selected !== this.config.selected) this.restart();
    }

    requestSubscription() {
        if (!this.config.subscription || this.refreshing) return;
        this.save({ subscription: Object.assign({}, this.config.subscription, { requested: true }) });
        this.subscriptionMessage = '';
        this.subscriptionRetryAt = 0;
        this.tick();
    }

    async refreshSubscription(lease, subscription) {
        this.refreshing = true;
        this.subscriptionMessage = 'Загружаем подписку…';
        try {
            const links = await fetchSubscription(subscription, lease, resolveAddress);
            if (subscription !== this.config.subscription) return;
            const selected = this.config.selected;
            this.save({ subscription: Object.assign({}, subscription, { links, requested: false }) });
            this.subscriptionMessage = 'Обновлено: ' + links.length + ' серверов.';
            if (selected !== this.config.selected) this.restart();
        } catch (error) {
            if (subscription !== this.config.subscription) return;
            try { this.save({ subscription: Object.assign({}, subscription, { requested: false }) }); }
            catch (_) { this.subscriptionRetryAt = Date.now() + 30000; }
            this.subscriptionMessage = error.message || 'Не удалось обновить подписку.';
        } finally { this.refreshing = false; }
    }

    setMode(mode) {
        if (MODES.includes(mode) && this.config.mode !== mode) {
            this.save({ mode });
            this.restart();
        }
    }

    toggleResume() { this.save({ resume: !this.config.resume }); }

    toggle() {
        if (!this.selected()) return false;
        if (!this.config.desired && this.config.mode === 'selected' && !this.config.routes.length) {
            this.message = 'Добавьте адреса для режима «Только выбранное» с телефона.';
            return false;
        }
        this.save({ desired: !this.config.desired });
        this.restart();
        return true;
    }

    restart() {
        this.retryAt = 0;
        this.stopChild();
        this.tick();
    }

    stopChild() {
        this.generation++;
        this.latency = null;
        this.checking = false;
        if (this.process) this.process.kill('SIGTERM');
    }

    readLease() {
        try {
            const lease = read(this.lease);
            if (!net.isIP(lease.ip) || !lease.interface) return null;
            return { ip: lease.ip, iface: lease.interface, dns: (lease.dns || []).filter((address) => net.isIP(address)) };
        } catch (_) { return null; }
    }

    async tick() {
        if (this.pending && !this.pair.session) this.pending = null;
        const lease = this.readLease();
        const subscription = this.config.subscription;
        if (subscription && subscription.requested && !this.refreshing) {
            if (!lease) this.subscriptionMessage = 'Подписка ждёт подключения mgu-uplink.';
            else if (!this.subscriptionRetryAt || Date.now() >= this.subscriptionRetryAt) this.refreshSubscription(lease, subscription);
        }
        if (!this.config.desired || !this.selected()) {
            this.status = 'offline';
            return;
        }
        if (this.config.mode === 'selected' && !this.config.routes.length) {
            this.status = 'noroutes';
            return;
        }
        if (!lease) {
            if (this.process) this.stopChild();
            this.status = 'uplink';
            return;
        }
        const fingerprint = JSON.stringify(lease);
        if (this.process && this.processFingerprint !== fingerprint) this.stopChild();
        if (this.process || this.starting || Date.now() < this.retryAt) return;
        this.starting = true;
        this.status = 'starting';
        this.message = '';
        const generation = this.generation;
        try {
            const profile = this.selected();
            const ip = await resolveAddress(profile.address, lease.dns);
            if (generation !== this.generation || JSON.stringify(this.readLease()) !== fingerprint) return;
            if (!this.runtime) {
                try { this.runtime = prepareRuntime(this.assets); } catch (_) {
                    throw new Error('Не удалось подготовить Xray к запуску.');
                }
            }
            const { binary, launcher } = this.runtime;
            const password = crypto.randomBytes(18).toString('hex');
            const args = ['run', '-format', 'json', '-c', 'stdin:'];
            const env = { XRAY_LOCATION_ASSET: this.assets, GOMAXPROCS: '2', GOMEMLIMIT: '80MiB' };
            const shellArgs = launcher ? [String(process.pid), binary].concat(args) : args;
            const child = spawn(launcher || binary, shellArgs, { stdio: ['pipe', 'ignore', 'ignore'], env });
            const exited = () => {
                if (this.process !== child) return;
                this.process = null;
                if (generation !== this.generation) return;
                this.retryAt = Date.now() + RETRY_MS;
                this.status = 'error';
                this.message = 'Xray остановился. Проверьте профиль и доступ к сети.';
            };
            this.process = child;
            this.processFingerprint = fingerprint;
            this.checkPassword = password;
            child.once('error', exited);
            child.once('exit', exited);
            child.stdin.on('error', () => {});
            child.stdin.end(JSON.stringify(xrayConfig(profile, ip, lease.dns, this.config.mode, this.config.routes, password)));
            setTimeout(() => {
                if (this.process !== child || this.generation !== generation) return;
                this.status = 'ready';
                this.check();
            }, 550).unref();
        } catch (error) {
            if (generation !== this.generation) return;
            this.status = 'error';
            this.message = error.message || 'Не удалось запустить Xray.';
            this.retryAt = Date.now() + RETRY_MS;
        } finally {
            this.starting = false;
        }
    }

    async check() {
        if (!this.process || this.checking || this.status === 'starting') return;
        const generation = this.generation;
        const child = this.process;
        this.checking = true;
        try {
            const latency = await proxyLatency(this.checkPassword, 8000);
            if (generation !== this.generation || this.process !== child) return;
            this.latency = latency;
            this.status = 'online';
            this.message = '';
        } catch (_) {
            if (generation !== this.generation || this.process !== child) return;
            this.latency = null;
            this.status = 'ready';
            this.message = 'Туннель не ответил на проверку.';
        } finally {
            if (generation === this.generation) this.checking = false;
        }
    }
}

module.exports = Client;
