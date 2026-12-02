const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('admin keeps single add and precheck, with selection actions and backups in separate controls', () => {
    const context = vm.createContext({ Date });
    vm.runInContext(read('frontend/script.js').replace('export const', 'const'), context);
    vm.runInContext('const HTML_CSS = "";\n' + read('frontend/index.js')
        .replace(/^import .*;\r?$/gm, '').replace(/export /g, ''), context);
    const template = isAdmin => context.HTML_TEMPLATE('Test', '', '', '', '', '', isAdmin);
    const admin = template(true);
    assert.ok(admin.includes('id="addDomainBtn"'));
    assert.ok(admin.includes('id="cfCheckBtn"'));
    assert.ok(admin.includes('id="adminMoreActions"'));
    assert.ok(admin.includes('id="selectionActions"'));
    assert.ok(!admin.includes('id="batchAddBtn"'));
    assert.ok(!admin.includes('id="batchAddDialog"'));
    assert.ok(!admin.includes('function initBatchAdd('));
    assert.doesNotMatch(template(false), /id="(?:selectionActions|adminMoreActions|domainFormModal)"/);
    for (const [, script] of admin.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(script);
});

test('selection actions track checked domains and only toggle the current page', () => {
    const fields = Object.fromEntries(['selectAllBtn', 'batchGroupBtn', 'batchDeleteBtn', 'selectionCount'].map(id => [id, {}]));
    const currentPageCards = [{ checked: false }, { checked: true }];
    const context = vm.createContext({ document: {
        getElementById: id => fields[id],
        querySelectorAll(selector) {
            assert.equal(selector, '#domainList .card-checkbox');
            return currentPageCards;
        },
    } });
    vm.runInContext(read('frontend/src/03-ui.js'), context);
    context.updateDomainSelectionControls();
    assert.equal(fields.selectionCount.textContent, '本页已选 1 项');
    assert.equal(fields.batchGroupBtn.disabled, false);
    context.toggleVisibleDomainSelection();
    assert.deepEqual(currentPageCards.map(card => card.checked), [true, true]);
    assert.equal(fields.selectAllBtn.textContent, '取消全选');
    context.toggleVisibleDomainSelection();
    assert.deepEqual(currentPageCards.map(card => card.checked), [false, false]);
    assert.equal(fields.batchDeleteBtn.disabled, true);
});

test('the single-domain form uses create-only for new records and the normal API for edits', async () => {
    const fields = { domain: { value: 'demo.example.com' }, editOriginalDomain: { value: '' }, domainFormModal: { style: {} } };
    const requests = [];
    const context = vm.createContext({
        DOMAINS_API: '/api/domains',
        document: { getElementById: id => fields[id] || { value: '' } },
        fetch: async (url, options) => {
            requests.push([url, JSON.parse(options.body).originalDomain]);
            return Response.json({ success: true });
        },
        showSuccess() {},
        showError(message) { assert.fail(message); },
    });
    vm.runInContext(['frontend/src/01-utils.js', 'frontend/src/02-api.js'].map(read).join('\n'), context);
    context.fetchDomains = async () => {};
    await context.submitDomainForm({ preventDefault() {} });
    fields.editOriginalDomain.value = 'old.example.com';
    await context.submitDomainForm({ preventDefault() {} });
    assert.deepEqual(requests, [
        ['/api/domains?createOnly=1', 'demo.example.com'], ['/api/domains', 'old.example.com'],
    ]);
});

test('create-only POST protects existing records and still auto-fills WHOIS when requested', async () => {
    const source = read('src/api/domains.js').replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
    const context = vm.createContext({ URL, Response, console: { log() {}, error() {} }, isPrimaryDomain: () => true,
        fetchDomainFromAPI: async () => ({ creationDate: '2026-01-02', expiryDate: '2027-01-02', registrar: 'WHOIS', registrarUrl: 'https://example.com' }),
    });
    vm.runInContext(source, context);
    const records = new Map([['domain:existing.com', { domain: 'existing.com', system: 'Original' }]]);
    const env = { DOMAIN_KV: {
        get: async key => records.get(key) ?? null,
        put: async (key, value) => records.set(key, JSON.parse(value)),
    } };
    const post = (domain, query = '', expirationDate = '2027-01-02') => context.onRequest({ env,
        request: new Request(`https://local.test/api/domains${query}`, {
            method: 'POST', body: JSON.stringify({ domain, system: 'Updated', expirationDate }),
        }) });
    assert.equal((await post('existing.com', '?createOnly=1')).status, 409);
    assert.equal(records.get('domain:existing.com').system, 'Original');
    assert.equal((await post('new.com', '?createOnly=1', '')).status, 200);
    assert.equal(records.get('domain:new.com').system, 'WHOIS');
    assert.equal(records.get('domain:new.com').expirationDate, '2027-01-02');
    assert.equal((await post('existing.com')).status, 200);
    assert.equal(records.get('domain:existing.com').system, 'Updated');
});
