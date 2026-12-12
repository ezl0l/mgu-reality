'use strict';

const http = require('http');
const tls = require('tls');
const { CHECK_PORT } = require('./profile');

function proxyLatency(password, timeout) {
    return new Promise((resolve, reject) => {
        const host = 'github.com';
        const start = process.hrtime();
        let finished = false;
        let tunnel;
        let secure;
        function done(error) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (secure) secure.destroy();
            if (tunnel) tunnel.destroy();
            request.destroy();
            const elapsed = process.hrtime(start);
            if (error) reject(error);
            else resolve(Math.round(elapsed[0] * 1000 + elapsed[1] / 1e6));
        }
        const request = http.request({
            hostname: '127.0.0.1', port: CHECK_PORT, path: host + ':443', method: 'CONNECT',
            headers: { Host: host + ':443', 'Proxy-Authorization': 'Basic ' + Buffer.from('check:' + password).toString('base64') },
            agent: false,
        });
        const timer = setTimeout(() => done(new Error('timeout')), timeout);
        request.once('error', done);
        request.once('connect', (response, socket, head) => {
            tunnel = socket;
            tunnel.once('error', done);
            if (response.statusCode !== 200 || head.length) return done(new Error('CONNECT failed'));
            secure = tls.connect({ socket, servername: host, rejectUnauthorized: true }, () => {
                secure.write('HEAD /robots.txt HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n');
            });
            secure.once('error', done);
            secure.once('end', () => done(new Error('empty response')));
            let firstLine = '';
            secure.on('data', (data) => {
                firstLine += data.toString('latin1');
                const end = firstLine.indexOf('\r\n');
                if (end < 0 && firstLine.length < 1024) return;
                done(/^HTTP\/1\.[01] [23]\d\d\b/.test(firstLine.slice(0, end)) ? null : new Error('HTTP check failed'));
            });
        });
        request.end();
    });
}

module.exports = { proxyLatency };
