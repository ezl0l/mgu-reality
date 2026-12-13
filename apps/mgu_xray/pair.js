'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const nacl = require('./nacl-fast.min');
const qr = require('./qrcode');

const PORT = 17893;
const TTL = 180000;

function address() {
    const hotspot = (os.networkInterfaces().wlan_bridge || []).find((item) =>
        item.family === 'IPv4' && item.address === '172.16.222.97');
    return hotspot && hotspot.address;
}

function matrix(url) {
    const code = qr(0, 'M');
    code.addData(url);
    code.make();
    return Array.from({ length: code.getModuleCount() }, (_, y) =>
        Array.from({ length: code.getModuleCount() }, (_, x) => code.isDark(y, x)));
}

const html = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Xray VPN · iDrive</title><link rel="stylesheet" href="/style.css">
<main><p class="brand">XRAY VPN <span>iDrive</span></p><h1>Импорт с телефона</h1>
<p>Скопируйте ссылку на сервер или подписку из Happ либо кабинета провайдера.</p>
<form id="import">
<label for="link">Сервер или подписка</label>
<textarea id="link" rows="3" maxlength="4096" placeholder="vless://… или https://…" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
<section id="subscription" hidden>
<label for="headers">Заголовки подписки</label>
<textarea id="headers" rows="5" maxlength="4096" placeholder="X-HWID: …&#10;X-Device-OS: …&#10;X-Device-Model: …&#10;X-Ver-OS: …" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
<p>Если провайдер требует заголовки, укажите по одному на строку. Можно задать User-Agent.</p>
</section>
<label class="toggle"><input id="edit" type="checkbox"> Обновить список маршрутизации</label>
<section id="rules" hidden>
<label for="list">Домены, IP или CIDR</label>
<textarea id="list" rows="5" maxlength="4096" placeholder="github.com&#10;api.beacondb.net" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
<p>Список используется в режиме «Только выбранное».</p>
</section>
<button type="submit">Передать на iDrive</button><p id="status" role="status"></p></form></main>
<script src="/nacl.js" defer></script><script src="/client.js" defer></script></html>`;
const css = `*{box-sizing:border-box}body{margin:0;background:#0a1019;color:#eef6ff;font:16px/1.5 system-ui,sans-serif}
main{width:min(100%,520px);margin:0 auto;padding:32px 22px}.brand{font-weight:750;color:#68dce9;letter-spacing:.14em}
.brand span{margin-left:10px;color:#aab8ca;font-weight:400;letter-spacing:0}h1{font-size:clamp(28px,6vw,42px);line-height:1.15;margin:26px 0 14px}
p{color:#b4c3d6}label{display:block;font-weight:650;margin:20px 0 8px}textarea,button{width:100%;font:inherit;border-radius:12px}
textarea{padding:12px;background:#131e2d;color:#eef6ff;border:1px solid #33475e;resize:vertical}
.toggle{display:flex;align-items:center;gap:8px;font-size:15px}.toggle input{accent-color:#69ddeb;width:18px;height:18px}
button{border:0;background:#6be0e6;color:#07141a;padding:14px;font-weight:750;margin:20px 0 0}
button:disabled{opacity:.55}#status{min-height:1.5em;color:#82e2e8}`;

class Pairing {
    constructor(stage) {
        this.stage = stage;
        this.session = null;
    }

    async open(host = address(), port = PORT) {
        this.close();
        if (!host) throw new Error('Подключите телефон к локальной Wi-Fi сети MGU.');
        const key = crypto.randomBytes(32);
        const state = { key, expires: Date.now() + TTL, sockets: new Set(), used: false };
        const server = http.createServer((req, res) => this.serve(state, req, res));
        state.server = server;
        state.host = host;
        this.session = state;
        server.on('connection', (socket) => {
            if (state.sockets.size >= 8) return socket.destroy();
            state.sockets.add(socket);
            socket.setTimeout(8000, () => socket.destroy());
            socket.once('close', () => state.sockets.delete(socket));
        });
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, host, resolve);
            });
        } catch (_) {
            if (this.session === state) this.close();
            throw new Error('Не удалось открыть локальную страницу импорта.');
        }
        if (this.session !== state) {
            server.close();
            throw new Error('Импорт закрыт.');
        }
        state.origin = 'http://' + host + ':' + server.address().port;
        state.url = state.origin + '/#' + key.toString('hex');
        state.matrix = matrix(state.url);
        state.timer = setTimeout(() => this.close(), TTL);
        state.timer.unref();
        return state.url;
    }

    serve(state, req, res) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        res.setHeader('Connection', 'close');
        function send(code, type, value) {
            res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' });
            res.end(value);
        }
        if (!state.origin || req.headers.host !== state.origin.slice(7)) return send(403, 'text/plain', 'Forbidden');
        if (Date.now() >= state.expires) return send(410, 'text/plain', 'Expired');
        if (req.method === 'GET') {
            if (req.url === '/') return send(200, 'text/html', html);
            if (req.url === '/style.css') return send(200, 'text/css', css);
            if (req.url === '/nacl.js' || req.url === '/client.js') {
                const file = req.url === '/nacl.js' ? 'nacl-fast.min.js' : 'pair-client.js';
                return send(200, 'application/javascript', fs.readFileSync(path.join(__dirname, file)));
            }
        }
        if (req.method !== 'POST' || req.url !== '/import') return send(404, 'text/plain', 'Not found');
        if (req.headers.origin !== state.origin || req.headers['content-type'] !== 'application/octet-stream') {
            return send(403, 'text/plain', 'Forbidden');
        }
        if (state.used) return send(409, 'text/plain', 'Ожидает подтверждения на iDrive.');
        const chunks = [];
        let size = 0;
        req.on('error', () => {});
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 37000) req.destroy();
            else chunks.push(chunk);
        });
        req.on('end', () => {
            if (state !== this.session || Date.now() >= state.expires) return send(410, 'text/plain', 'Срок действия QR истёк.');
            if (state.used) return send(409, 'text/plain', 'Ожидает подтверждения на iDrive.');
            const body = Buffer.concat(chunks);
            if (body.length < 41) return send(403, 'text/plain', 'Неверный код импорта.');
            const clear = nacl.secretbox.open(body.subarray(24), body.subarray(0, 24), state.key);
            if (!clear) return send(403, 'text/plain', 'Неверный код импорта.');
            try {
                const value = JSON.parse(Buffer.from(clear).toString('utf8'));
                this.stage(value);
                state.used = true;
                return send(202, 'text/plain', 'Принято. Подтвердите изменения на экране iDrive.');
            } catch (error) {
                return send(400, 'text/plain', error.message || 'Не удалось прочитать данные.');
            }
        });
    }

    close() {
        const state = this.session;
        if (!state) return;
        this.session = null;
        clearTimeout(state.timer);
        state.server.close();
        for (const socket of state.sockets) socket.destroy();
        state.key.fill(0);
    }
}

module.exports = { Pairing, matrix };
