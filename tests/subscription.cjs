'use strict';

const assert = require('assert');
const https = require('https');
const { PassThrough, EventEmitter } = require('stream');
const { fetchSubscription, subscriptionHeaders, subscriptionProfiles } = require('../apps/mgu_xray/subscription');
const { parse } = require('../apps/mgu_xray/profile');

const link = 'vless://11111111-2222-4333-8444-555555555555@192.0.2.1:443?security=reality&sni=example.com&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=1234&type=tcp&flow=xtls-rprx-vision';
const second = link.replace('192.0.2.1', '192.0.2.2');

async function main() {
    const qq = parse(link.replace('vless:', 'vless\\:') + '&fp=qq&mantaray-routing=universal');
    assert.strictEqual(qq.outbound.streamSettings.realitySettings.fingerprint, 'qq');
    const list = [link, 'ss://ignored', link, second].join('\n');
    const encoded = Buffer.from(list).toString('base64').replace(/=+$/, '');
    assert.deepStrictEqual(subscriptionProfiles(Buffer.from(encoded)), [link, second]);
    assert.deepStrictEqual(subscriptionProfiles(Buffer.from(list)), [link, second]);
    assert.throws(() => subscriptionHeaders('authorization: ok\rHost: injected'), /заголовки/);
    assert.throws(() => subscriptionHeaders('Host: injected'), /заголовки/);
    assert.throws(() => subscriptionHeaders('X-HWID: one\nx-hwid: two'), /заголовки/);

    const sent = [];
    let redirect = '/final';
    const original = https.get;
    https.get = (options, callback) => {
        sent.push(options);
        const req = new EventEmitter();
        req.destroy = () => {};
        const res = new PassThrough();
        process.nextTick(() => {
            res.statusCode = options.path === '/start' ? 302 : 200;
            res.headers = res.statusCode === 302 ? { location: redirect } : {};
            callback(res);
            if (res.statusCode === 200) res.end(list);
        });
        return req;
    };
    try {
        const settings = { url: 'https://provider.test/start', headers: 'X-HWID: demo-test\nX-Device-OS: Linux\nUser-Agent: User-Agent-Test' };
        const lease = { ip: '192.168.10.11', dns: ['1.1.1.1'] };
        const lookup = async () => '8.8.8.8';
        assert.deepStrictEqual(await fetchSubscription(settings, lease, lookup), [link, second]);
        assert.strictEqual(sent.length, 2);
        for (const request of sent) {
            assert.strictEqual(request.headers['x-hwid'], 'demo-test');
            assert.strictEqual(request.headers['x-device-os'], 'Linux');
            assert.strictEqual(request.headers['user-agent'], 'User-Agent-Test');
            assert.strictEqual(request.localAddress, lease.ip);
        }
        redirect = 'https://other.test/';
        await assert.rejects(fetchSubscription(settings, lease, lookup), /другой домен/);
        assert.strictEqual(sent.length, 3);
        await assert.rejects(fetchSubscription(settings, lease, async () => '127.0.0.1'), /общедоступном/);
        assert.strictEqual(sent.length, 3);
    } finally { https.get = original; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
