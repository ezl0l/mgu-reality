'use strict';

const mgu = require('./kit/mgu');
const Client = require('./client');
const { MODES, LABELS } = require('./routing');
const subscriptionUrl = require('./subscription').subscriptionUrl;

const C = {
    bg: '#0a1019', panel: '#101b2a', inset: '#172638', stroke: '#294156',
    text: '#eef7ff', dim: '#a6bbce', quiet: '#7894ad', cyan: '#6be1e6', dark: '#092029',
    green: '#7de5bc', amber: '#f5bd7c', red: '#fea2a5',
};
const STATUS = {
    offline: ['Отключён', 'Прокси остановлен', C.dim],
    uplink: ['Нет сети', 'Ожидание mgu-uplink', C.amber],
    noroutes: ['Нужен список', 'Добавьте адреса через телефон', C.amber],
    starting: ['Подключение', 'Запускается Xray', C.cyan],
    ready: ['Прокси запущен', 'Ожидается ответ туннеля', C.amber],
    online: ['Подключён', 'Туннель ответил', C.green],
    error: ['Ошибка запуска', 'Проверьте профиль и интернет', C.red],
};

function text(cv, value, x, y, size, color, weight) {
    return cv.text(String(value), x, y, size, color || C.text, { font: weight || 'label', literal: true });
}

function panel(cv, x, y, w, h) {
    cv.roundRect(x, y, w, h, 22, C.panel);
    cv.strokeRoundRect(x, y, w, h, 22, 1, C.stroke);
}

function button(cv, x, y, w, h, title, action, key, primary) {
    cv.roundRect(x, y, w, h, 12, primary ? C.cyan : C.inset);
    if (!primary) cv.strokeRoundRect(x, y, w, h, 12, 1, C.stroke);
    text(cv, title, x + 17, y + Math.floor(h / 2) + 8, 24, primary ? C.dark : C.text, 'bold');
    cv.target(x, y, w, h, action, key, 12);
}

function trim(name, max) {
    return name.length > max ? name.slice(0, max - 1) + '…' : name;
}

function qrImage(cv, cells, x, y) {
    const scale = 5;
    const edge = (cells.length + 8) * scale;
    cv.roundRect(x - 9, y - 9, edge + 18, edge + 18, 12, '#ffffff');
    cells.forEach((row, i) => {
        let start = -1;
        for (let j = 0; j <= row.length; j++) {
            if (row[j] && start < 0) start = j;
            if (!row[j] && start >= 0) {
                cv.fillRect(x + (4 + start) * scale, y + (4 + i) * scale, (j - start) * scale, scale, '#08121b');
                start = -1;
            }
        }
    });
}

function background(ctx) {
    const client = new Client(ctx.dataDir).start();
    process.once('exit', () => client.close());
    return client;
}

mgu.run({
    background,
    async start(ctx) {
        const { ui } = ctx;
        const client = ctx.background || new Client(ctx.dataDir, { demo: true }).start();
        let sidebar = 'routing';
        let page = 0;
        let deleteId = null;
        let uiError = '';
        let last = '';

        function action(fn) {
            return () => {
                uiError = '';
                try {
                    const result = fn();
                    if (result && result.catch) result.catch((error) => { uiError = error.message; repaint(true); });
                } catch (error) { uiError = error.message; }
                repaint(true);
            };
        }

        function openSidebar(name) {
            if (name !== 'pair') client.cancelPair();
            deleteId = null;
            sidebar = name;
        }

        const showProfiles = action(() => openSidebar(sidebar === 'profiles' ? 'routing' : 'profiles'));
        const showPair = action(async () => {
            if (sidebar === 'pair' && client.pair.session) return openSidebar('routing');
            openSidebar('pair');
            await client.openPair();
            repaint(true);
        });
        const toggle = action(() => {
            if (!client.selected()) return showPair();
            client.toggle();
        });
        const ping = action(() => client.check());

        function repaint(force) {
            const profile = client.selected();
            const conf = client.config;
            const subscription = conf.subscription;
            const pairing = client.pair.session;
            const session = pairing && pairing.matrix ? pairing : null;
            const time = session ? Math.max(0, Math.ceil((session.expires - Date.now()) / 1000)) : 0;
            const stamp = JSON.stringify([sidebar, page, deleteId, client.status, client.message, client.latency,
                client.checking, conf.mode, conf.desired, conf.resume, conf.selected, conf.routes.length,
                client.profiles.map((item) => [item.id, item.name]), Boolean(client.pending), Boolean(pairing),
                session && session.expires, time, uiError, client.refreshing, client.subscriptionMessage,
                subscription && subscription.links.length]);
            if (stamp === last && !force) return;
            last = stamp;
            const cv = ctx.canvas(1600, 520).clear(C.bg);
            panel(cv, 22, 58, 712, 389);
            const state = STATUS[client.status] || STATUS.offline;
            cv.circle(57, 98, 6, state[2]);
            text(cv, state[0], 76, 107, 31, state[2], 'bold');
            text(cv, state[1], 48, 143, 23, C.dim);
            if (profile) {
                text(cv, trim(profile.name, 32), 48, 208, 38, C.text, 'bold');
                text(cv, trim(profile.address + ':' + profile.port, 49), 48, 243, 22, C.quiet);
            } else {
                text(cv, 'Добавьте профиль', 48, 208, 38, C.text, 'bold');
                text(cv, 'Импортируйте ссылку с телефона', 48, 243, 24, C.quiet);
            }
            cv.fillRect(48, 270, 656, 1, C.stroke);
            text(cv, 'ПИНГ ЧЕРЕЗ ТУННЕЛЬ', 48, 303, 19, C.quiet, 'bold');
            text(cv, client.checking ? 'Проверяем…' : client.latency === null ? '—' : client.latency + ' мс',
                48, 350, 36, C.text, 'bold');
            if (profile && client.process) button(cv, 440, 290, 264, 63, 'Проверить пинг', ping, 'ping', false);
            button(cv, 48, 369, 400, 55, profile ? conf.desired ? 'Отключить VPN' : 'Подключить VPN' : 'Импорт с телефона',
                toggle, 'connect', !conf.desired);

            panel(cv, 758, 58, 820, 389);
            if (sidebar === 'routing') {
                text(cv, 'Маршрутизация', 788, 106, 34, C.text, 'bold');
                text(cv, 'Для приложений, использующих локальный прокси', 788, 141, 23, C.dim);
                MODES.forEach((mode, index) => {
                    const y = 161 + 55 * index;
                    const selected = conf.mode === mode;
                    const label = LABELS[mode] + (mode === 'selected' ? '  ·  ' + conf.routes.length : '');
                    button(cv, 788, y, 465, 45, label, action(() => client.setMode(mode)), mode, selected);
                });
                button(cv, 1273, 161, 275, 45, 'Профили  ·  ' + client.profiles.length, showProfiles, 'profiles', false);
                button(cv, 1273, 216, 275, 45, 'Импорт / список', showPair, 'import', false);
                const resume = 'После запуска  ' + (conf.resume ? 'Вкл.' : 'Выкл.');
                button(cv, 1273, 271, 275, 45, resume, action(() => client.toggleResume()), 'resume', false);
                button(cv, 1273, 326, 275, 45, 'Подписка', action(() => openSidebar('subscription')), 'subscription', false);
                text(cv, 'SOCKS5  127.0.0.1:17890', 788, 372, 23, C.dim);
                text(cv, 'HTTP  127.0.0.1:17891', 788, 408, 23, C.dim);
            } else if (sidebar === 'profiles') {
                text(cv, 'Профили', 788, 106, 34, C.text, 'bold');
                button(cv, 1330, 74, 218, 48, 'К настройкам', showProfiles, 'back', false);
                const pages = Math.max(1, Math.ceil(client.profiles.length / 4));
                page = Math.min(page, pages - 1);
                const items = client.profiles.slice(page * 4, page * 4 + 4);
                if (!items.length) text(cv, 'Сохранённых профилей пока нет', 788, 160, 25, C.dim);
                items.forEach((item, index) => {
                    const y = 142 + index * 56;
                    const current = item.id === conf.selected;
                    button(cv, 788, y, 532, 47, trim(item.name, 35) + (current ? '  ·  выбран' : ''),
                        action(() => { deleteId = null; client.select(item.id); }), 'profile-' + item.id, current);
                    if (client.isManual(item.id)) {
                        const confirm = deleteId === item.id;
                        button(cv, 1335, y, 213, 47, confirm ? 'Подтвердить' : 'Удалить',
                            action(() => {
                                if (!confirm) { deleteId = item.id; return; }
                                client.remove(item.id);
                                deleteId = null;
                            }), 'remove-' + item.id, false);
                    } else text(cv, 'Подписка', 1345, y + 31, 22, C.quiet);
                });
                button(cv, 788, 376, 333, 49, 'Импорт с телефона', showPair, 'profiles-import', false);
                if (pages > 1) button(cv, 1143, 376, 275, 49, 'Страница ' + (page + 1) + '/' + pages,
                    action(() => { page = (page + 1) % pages; deleteId = null; }), 'profiles-next', false);
            } else if (sidebar === 'subscription') {
                text(cv, 'Подписка', 788, 106, 34, C.text, 'bold');
                button(cv, 1330, 74, 218, 48, 'К настройкам', action(() => openSidebar('routing')), 'back', false);
                if (subscription) {
                    text(cv, trim(subscriptionUrl(subscription.url).hostname, 44), 788, 170, 29, C.text, 'bold');
                    text(cv, 'Серверов: ' + subscription.links.length, 788, 213, 23, C.dim);
                    if (client.subscriptionMessage) text(cv, trim(client.subscriptionMessage, 71), 788, 258, 22, C.amber);
                    button(cv, 788, 291, 287, 53, client.refreshing ? 'Загрузка…' : 'Обновить',
                        action(() => client.requestSubscription()), 'refresh', !client.refreshing);
                    const confirm = deleteId === 'subscription';
                    button(cv, 1100, 291, 273, 53, confirm ? 'Подтвердить' : 'Удалить подписку', action(() => {
                        if (!confirm) { deleteId = 'subscription'; return; }
                        client.removeSubscription();
                        deleteId = null;
                    }), 'remove-subscription', false);
                } else text(cv, 'Добавьте HTTPS-ссылку с телефона', 788, 173, 25, C.dim);
                button(cv, 788, 376, 333, 49, subscription ? 'Заменить с телефона' : 'Импорт с телефона', showPair, 'subscription-import', false);
            } else {
                text(cv, 'Импорт с телефона', 788, 106, 34, C.text, 'bold');
                if (client.pending && session) {
                    const pending = client.pending;
                    const name = pending.subscription ? pending.subscription.hostname : pending.profile && pending.profile.name;
                    text(cv, name ? trim(name, 39) : 'Обновление правил', 788, 174, 29, C.text, 'bold');
                    const detail = pending.subscription ? 'Сохранить HTTPS-подписку' : 'Профиль готов к сохранению';
                    text(cv, pending.routes ? 'Адресов в списке: ' + pending.routes.length : detail,
                        788, 220, 23, C.dim);
                    button(cv, 788, 290, 280, 56, 'Сохранить', action(() => {
                        client.acceptPair(); openSidebar(pending.subscription ? 'subscription' : 'routing');
                    }), 'accept', true);
                } else if (session) {
                    text(cv, 'Подключите телефон к Wi-Fi BMW', 788, 159, 24, C.dim);
                    text(cv, 'Откройте QR камерой телефона', 788, 204, 24, C.text);
                    text(cv, 'Вставьте сервер или подписку', 788, 249, 24, C.text);
                    text(cv, 'Код истечёт через ' + time + ' с', 788, 336, 22, C.quiet);
                    qrImage(cv, session.matrix, 1266, 150);
                } else if (pairing) {
                    text(cv, 'Открываем страницу импорта…', 788, 172, 25, C.dim);
                } else {
                    text(cv, 'Для импорта нужна локальная сеть MGU', 788, 172, 25, C.dim);
                    button(cv, 788, 210, 280, 56, 'Открыть QR', showPair, 'pair-retry', true);
                }
                button(cv, 788, 376, 250, 49, 'Закрыть', action(() => openSidebar('routing')), 'pair-close', false);
            }
            const note = uiError || client.message || 'MGU Store / Настройки / Прокси';
            text(cv, trim(note, 108), 24, 488, 25, uiError || client.message ? C.amber : C.quiet);
            return ui.image('MAIN_GFX', cv);
        }

        if (ctx.hideButton) {
            for (const id of ['BTN_TOGGLE', 'BTN_PROFILES', 'BTN_PAIR', 'BTN_CHECK']) ctx.hideButton(id);
        }
        ui.onClick('BTN_TOGGLE', toggle);
        ui.onClick('BTN_PROFILES', showProfiles);
        ui.onClick('BTN_PAIR', showPair);
        ui.onClick('BTN_CHECK', ping);
        if (ui.onVisible) ui.onVisible((screen, visible) => {
            if (screen === 'MAIN' && !visible) openSidebar('routing');
        });
        if (ctx.onLayout) ctx.onLayout(() => repaint(true));
        ctx.loop('MAIN', 5, repaint);
        await repaint(true);
    },
});
