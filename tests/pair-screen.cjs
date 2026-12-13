'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const app = path.join(__dirname, '../apps/mgu_xray');
const source = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : fs.readFileSync(path.join(app, 'main.js'), 'utf8');
let implementation;
vm.runInNewContext(source, {
    require(name) {
        if (name === './kit/mgu') return { run(value) { implementation = value; } };
        return require(path.join(app, name));
    },
});

async function main() {
    const targets = new Map();
    const lines = [];
    let complete;
    const client = {
        status: 'offline',
        latency: null,
        profiles: [],
        config: { mode: 'all', routes: [] },
        pair: { session: null },
        selected() {},
        openPair() {
            const session = this.pair.session = { expires: Date.now() + 180000 };
            return new Promise(resolve => {
                complete = () => {
                    session.matrix = [[true]];
                    resolve();
                };
            });
        },
    };
    const canvas = {
        clear() { lines.length = 0; return this; },
        roundRect() {},
        strokeRoundRect() {},
        circle() {},
        fillRect() {},
        text(value) { lines.push(value); },
        target(x, y, w, h, action, key) { targets.set(key, action); },
    };
    await implementation.start({
        background: client,
        canvas: () => canvas,
        loop() {},
        ui: { onClick() {}, image() {} },
    });
    targets.get('connect')();
    assert(lines.includes('Открываем страницу импорта…'));
    complete();
    await new Promise(resolve => setImmediate(resolve));
    assert(lines.includes('Откройте QR камерой телефона'));
    assert(!lines.some(line => /Cannot read|undefined/.test(line)));
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
