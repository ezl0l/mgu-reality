'use strict';

const fragment = location.hash.slice(1);
const key = /^[a-f0-9]{64}$/.test(fragment) ? Uint8Array.from(fragment.match(/../g), (byte) => parseInt(byte, 16)) : null;
history.replaceState(null, '', location.pathname);
const byId = (id) => document.getElementById(id);
const form = byId('import');
const link = byId('link');
const edit = byId('edit');
const list = byId('list');
const status = byId('status');
const submit = form.querySelector('button');
const hasSubscription = () => /^(https:\/\/|happ:\/\/add\/)/i.test(link.value.trim());
link.addEventListener('input', () => { byId('subscription').hidden = !hasSubscription(); });
edit.addEventListener('change', () => { byId('rules').hidden = !edit.checked; });
if (!key) {
    submit.disabled = true;
    status.textContent = 'Отсканируйте новый QR на экране iDrive.';
}
form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!key || submit.disabled) return;
    if (!link.value.trim() && !edit.checked) {
        status.textContent = 'Вставьте ссылку или выберите обновление списка маршрутизации.';
        return;
    }
    const value = { link: link.value.trim() };
    if (hasSubscription()) value.headers = byId('headers').value;
    if (edit.checked) value.routes = list.value;
    submit.disabled = true;
    status.textContent = 'Отправляем на iDrive…';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
        const nonce = crypto.getRandomValues(new Uint8Array(24));
        const boxed = nacl.secretbox(new TextEncoder().encode(JSON.stringify(value)), nonce, key);
        const body = new Uint8Array(nonce.length + boxed.length);
        body.set(nonce);
        body.set(boxed, nonce.length);
        const response = await fetch('/import', {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
            cache: 'no-store', credentials: 'omit', signal: controller.signal,
        });
        status.textContent = await response.text();
        if (response.ok) {
            form.reset();
            byId('rules').hidden = true;
            byId('subscription').hidden = true;
            key.fill(0);
            return;
        }
    } catch (_) {
        status.textContent = 'iDrive не отвечает. Проверьте Wi-Fi и откройте новый QR.';
    } finally { clearTimeout(timer); }
    submit.disabled = false;
});
