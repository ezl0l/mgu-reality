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

const LIMIT = 8;
const RETRY_MS = 8000;

function defaults() {
    return { selected: null, links: [], mode: 'all', routes: [], resume: false, desired: false };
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
        this.pair = new Pairing((payload) => this.stage(payload));
        try {
            const saved = read(this.file);
            const profiles = saved.links.slice(0, LIMIT).map(parse);
            this.config = {
                selected: profiles.some((p) => p.id === saved.selected) ? saved.selected : (profiles[0] || {}).id || null,
                links: profiles.map((profile) => profile.link),
                mode: MODES.includes(saved.mode) ? saved.mode : 'all',
                routes: parseList((saved.routes || []).join('\n')),
                resume: saved.resume === true,
                desired: saved.resume === true && saved.desired === true,
            };
        } catch (error) {
            if (error.code !== 'ENOENT') this.message = 'Не удалось прочитать сохранённые профили.';
        }
        this.profiles = this.config.links.map(parse);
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
        const temp = this.file + '.' + crypto.randomBytes(6).toString('hex');
        try {
            fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temp, this.file);
        } catch (_) {
            try { fs.unlinkSync(temp); } catch (_) { /* no temp file */ }
            throw new Error('Не удалось сохранить настройки.');
        }
        this.config = value;
        this.profiles = value.links.map(parse);
    }

    selected() { return this.profiles.find((profile) => profile.id === this.config.selected); }

    stage(payload) {
        if (!payload || typeof payload.link !== 'string') throw new Error('Не удалось прочитать данные.');
        const profile = payload.link ? parse(payload.link) : null;
        const routes = payload.routes === undefined ? null : parseList(payload.routes);
        if (!profile && !routes) throw new Error('Нет изменений для импорта.');
        if (profile && this.profiles.length >= LIMIT && !this.profiles.some((p) => p.id === profile.id)) {
            throw new Error('Удалите один из 8 сохранённых профилей.');
        }
        this.pending = { profile, routes };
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
            update.links = this.profiles.filter((p) => p.id !== item.profile.id).map((p) => p.link).concat(item.profile.link);
            update.selected = this.config.selected || item.profile.id;
        }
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
        const remaining = this.profiles.filter((profile) => profile.id !== id);
        const selected = this.config.selected === id ? (remaining[0] || {}).id || null : this.config.selected;
        this.save({ links: remaining.map((p) => p.link), selected, desired: Boolean(selected) && this.config.desired });
        this.restart();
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
        if (!this.config.desired || !this.selected()) {
            this.status = 'offline';
            return;
        }
        if (this.config.mode === 'selected' && !this.config.routes.length) {
            this.status = 'noroutes';
            return;
        }
        const lease = this.readLease();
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
