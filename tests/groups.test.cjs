const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', name), 'utf8');

test('saving includes groups still typed in the input, alongside existing tags', async () => {
    const fields = {
        domain: { value: 'example.com' },
        groups: { value: '已有, 分组甲，乙' },
        groupsInput: { value: '工作，私人' },
        domainFormModal: { style: {} },
    };
    let submitted;
    const context = vm.createContext({
        DOMAINS_API: '/api/domains',
        document: {
            getElementById: id => fields[id] || { value: '', style: {} },
            querySelectorAll: () => [{ dataset: { group: '已有' } }],
        },
        fetch: async (url, options) => {
            submitted = JSON.parse(options.body);
            return Response.json({ success: true });
        },
        showSuccess() {},
        showError(message) { assert.fail(message); },
    });
    vm.runInContext(['01-utils.js', '02-api.js', '04-form.js'].map(read).join('\n'), context);
    context.fetchDomains = async () => {};
    await context.submitDomainForm({ preventDefault() {} });
    assert.equal(submitted.groups, '已有, 分组甲，乙, 工作, 私人');
});

test('imported group arrays and strings work in rendering, search and group filters', () => {
    const context = vm.createContext({
        allDomains: [{ domain: 'example.com', groups: [' 工作 ', '私人'] }, { domain: 'other.com', groups: '自用, 工作' }],
        currentGroup: '工作', currentExcludedGroups: new Set(), currentSearchTerm: '私人', currentStatusFilter: '',
        renderDomainCards() {}, renderSummary() {},
    });
    vm.runInContext(['01-utils.js', '03-ui.js', '05-filters.js'].map(read).join('\n'), context);
    context.renderDomainCards = () => {};
    context.renderSummary = () => {};
    context.getDomainStatus = () => ({ statusText: '正常' });
    context.applyFiltersAndSearch();
    assert.deepEqual(Array.from(context.currentFilteredDomains, row => row.domain), ['example.com']);
    context.currentSearchTerm = '';
    context.applyFiltersAndSearch();
    assert.equal(context.currentFilteredDomains.length, 2);
    context.currentSearchTerm = '自用, 工作';
    context.applyFiltersAndSearch();
    assert.deepEqual(Array.from(context.currentFilteredDomains, row => row.domain), ['other.com']);
    assert.match(context.renderGroupTags(['个人']), /个人/);
    assert.match(context.renderGroupTags(['A < B']), /A &lt; B/);
});

test('multiple excluded groups hide any matching member and combine with the other filters', () => {
    const context = vm.createContext({
        allDomains: [
            { domain: 'multi.example', groups: ['已处理', '待续费'], expirationDate: 'normal' },
            { domain: 'parked.example', groups: '暂缓, 待续费', expirationDate: 'normal' },
            { domain: 'keep.example', groups: '待续费', expirationDate: 'normal' },
            { domain: 'ungrouped.example', expirationDate: 'soon' },
            { domain: 'other.net', expirationDate: 'soon' },
        ],
        currentPage: 3, currentGroup: '全部', currentExcludedGroups: new Set(), currentSearchTerm: 'example',
        currentStatusFilter: '',
        renderDomainCards() {}, renderSummary() {}, renderGroupTabs() {}, updateExcludedGroupControls() {},
    });
    vm.runInContext(['01-utils.js', '05-filters.js'].map(read).join('\n'), context);
    context.getDomainStatus = state => ({ statusText: state });
    assert.equal(typeof context.handleExcludedGroupChange, 'function');
    const names = () => Array.from(context.currentFilteredDomains, row => row.domain);
    const toggle = (value, checked = true) => context.handleExcludedGroupChange({ target: { type: 'checkbox', value, checked } });
    toggle('已处理');
    toggle('暂缓');
    assert.equal(context.currentPage, 1);
    assert.deepEqual(names(), ['keep.example', 'ungrouped.example']);
    context.currentStatusFilter = 'normal';
    context.applyFiltersAndSearch();
    assert.deepEqual(names(), ['keep.example']);
    context.currentGroup = '待续费';
    context.applyFiltersAndSearch();
    assert.deepEqual(names(), ['keep.example']);
    toggle('暂缓', false);
    assert.deepEqual(names(), ['parked.example', 'keep.example']);
    context.clearExcludedGroups();
    assert.deepEqual(names(), ['multi.example', 'parked.example', 'keep.example']);
});

test('rebuilding filters preserves surviving exclusions and removes vanished ones', () => {
    const elements = Object.fromEntries(['groupTabs', 'excludedGroupOptions', 'excludedGroupCount', 'clearExcludedGroups'].map(id => [id, {}]));
    const context = vm.createContext({
        allDomains: [{ domain: 'done.example', groups: '已处理' }, { domain: 'parked.example', groups: '暂缓' },
            { domain: 'left.example', groups: 'A < B' }],
        currentPage: 2, lastOperatedDomain: null, currentGroup: '未分组', currentExcludedGroups: new Set(['已处理', '暂缓']),
        currentSearchTerm: '', currentStatusFilter: '',
        document: { getElementById: id => elements[id] },
    });
    vm.runInContext(['01-utils.js', '02-api.js', '03-ui.js', '05-filters.js'].map(read).join('\n'), context);
    context.renderDomainCards = () => {};
    context.renderSummary = () => {};
    context.getDomainStatus = () => ({ statusText: '正常' });
    context.resetFiltersAndRender();
    assert.equal(elements.excludedGroupCount.textContent, '（2）');
    assert.match(elements.excludedGroupOptions.innerHTML, /A &lt; B/);
    assert.deepEqual(Array.from(context.currentFilteredDomains, row => row.domain), ['left.example']);
    context.allDomains = [{ domain: 'left.example' }, { domain: 'done.example', groups: '已处理' }];
    context.resetFiltersAndRender();
    assert.deepEqual(Array.from(context.currentExcludedGroups), ['已处理']);
    assert.equal(elements.excludedGroupCount.textContent, '（1）');
    assert.equal(elements.clearExcludedGroups.disabled, false);
});

test('batch grouping only appends the tag and reports missing or failed records', async () => {
    const context = vm.createContext({ URL, Response, console });
    const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'domains.js'), 'utf8');
    vm.runInContext(api.replace(/^import .*;\r?$/gm, '').replace(/export /g, ''), context);
    const records = new Map([
        ['domain:first.example', { domain: 'first.example', groups: ['续费', '个人'], expirationDate: '2028-01-01' }],
        ['domain:done.example', { domain: 'done.example', groups: '已处理' }],
        ['domain:failed.example', { domain: 'failed.example', groups: '个人' }],
        ['domain:unselected.example', { domain: 'unselected.example', groups: '未选中' }],
    ]);
    let writes = 0;
    const env = { DOMAIN_KV: {
        get: async key => records.get(key) ?? null,
        put: async (key, value) => {
            if (key === 'domain:failed.example') throw new Error('write failed');
            writes++;
            records.set(key, JSON.parse(value));
        },
    } };
    const patch = async (domains, group) => {
        const response = await context.onRequest({ env, request: new Request('https://local.test/api/domains?action=addGroup', {
            method: 'PATCH', body: JSON.stringify({ domains, group }),
        }) });
        return { status: response.status, body: await response.json() };
    };
    const { status, body } = await patch(['first.example', 'done.example', 'missing.example', 'failed.example', 'first.example'], ' 已处理 ');
    assert.equal(status, 200);
    assert.equal(writes, 1);
    assert.deepEqual(body.updated, [
        { domain: 'first.example', groups: '续费, 个人, 已处理', changed: true },
        { domain: 'done.example', groups: '已处理', changed: false },
    ]);
    assert.deepEqual(body.failed, ['missing.example', 'failed.example']);
    assert.equal(records.get('domain:first.example').expirationDate, '2028-01-01');
    assert.equal(records.get('domain:unselected.example').groups, '未选中');
    assert.equal(records.get('domain:failed.example').groups, '个人');
    assert.equal((await patch(['first.example'], '已处理')).body.updated[0].changed, false);
    assert.equal((await patch(['first.example'], '多个,标签')).status, 400);
    assert.equal(writes, 1);
});

test('batch grouping uses the saved results without resetting the exclusion', async () => {
    const calls = [];
    const context = vm.createContext({
        DOMAINS_API: '/api/domains', currentGroup: '全部', currentExcludedGroups: new Set(['已处理']),
        currentSearchTerm: '', currentStatusFilter: '',
        allDomains: [{ domain: 'selected.example', groups: '私人' }, { domain: 'failed.example', groups: '' }],
        renderGroupTabs() {}, renderDomainCards() {}, renderSummary() {},
        fetch: async (url, options) => {
            calls.push({ url, method: options.method, body: JSON.parse(options.body) });
            return Response.json({ updated: [{ domain: 'selected.example', groups: '私人, 已处理', changed: true }],
                failed: ['failed.example'] });
        },
    });
    vm.runInContext(['01-utils.js', '02-api.js', '05-filters.js'].map(read).join('\n'), context);
    context.getDomainStatus = () => ({ statusText: '正常' });
    const result = await context.batchAddDomainGroup(['selected.example', 'failed.example'], '已处理');
    assert.deepEqual(calls, [{ url: '/api/domains?action=addGroup', method: 'PATCH',
        body: { domains: ['selected.example', 'failed.example'], group: '已处理' } }]);
    assert.deepEqual(Array.from(context.currentExcludedGroups), ['已处理']);
    assert.deepEqual(Array.from(context.currentFilteredDomains, row => row.domain), ['failed.example']);
    assert.deepEqual(result.failed, ['failed.example']);
});

test('batch grouping dialog submits the checked domains and retries only failures', async () => {
    const controls = new Map();
    const element = id => {
        if (!controls.has(id)) controls.set(id, {
            handlers: {},
            addEventListener(name, callback) { this.handlers[name] = callback; },
            showModal() { this.open = true; },
            close() { this.open = false; },
            replaceChildren() {},
        });
        return controls.get(id);
    };
    const checked = [{ dataset: { domain: 'first.example' } }, { dataset: { domain: 'second.example' } }];
    const calls = [];
    const context = vm.createContext({
        document: {
            getElementById: element,
            querySelectorAll(selector) {
                assert.equal(selector, '#domainList .card-checkbox:checked');
                return checked;
            },
        },
        allDomains: [],
        batchAddDomainGroup: async (domains, group) => {
            calls.push({ domains: Array.from(domains), group });
            return { updated: [{ changed: true }], failed: calls.length === 1 ? ['second.example'] : [] };
        },
        showAlert() { assert.fail('the checked records should open the dialog'); },
        showSuccess() {},
    });
    vm.runInContext(['01-utils.js', '04-form.js'].map(read).join('\n'), context);
    context.initBatchGroupForm();
    element('batchGroupBtn').handlers.click();
    assert.equal(element('batchGroupDialog').open, true);
    element('batchGroupName').value = '已处理';
    await element('batchGroupForm').handlers.submit({ preventDefault() {} });
    assert.match(element('batchGroupStatus').textContent, /second\.example/);
    assert.equal(element('batchGroupDialog').open, true);
    await element('batchGroupForm').handlers.submit({ preventDefault() {} });
    assert.deepEqual(calls, [
        { domains: ['first.example', 'second.example'], group: '已处理' },
        { domains: ['second.example'], group: '已处理' },
    ]);
    assert.equal(element('batchGroupDialog').open, false);
});

test('public template renders group labels with special characters as data', () => {
    const context = vm.createContext({ HTML_CSS: '', HTML_JS: '' });
    const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'index.js'), 'utf8');
    vm.runInContext(source.replace(/^import .*;\r?$/gm, '').replace(/export /g, ''), context);
    const domains = [{ domain: '*****.com', groups: 'A < B' }];
    const html = context.HTML_TEMPLATE('Test', '', '', '', '', '', false, domains);
    const admin = context.HTML_TEMPLATE('Test', '', '', '', '', '', true);
    assert.ok(admin.includes('<details id="excludedGroupFilter"'));
    assert.ok(!html.includes('<details id="excludedGroupFilter"'));
    assert.match(admin, /<dialog id="batchGroupDialog"/);
    assert.doesNotMatch(html, /<dialog id="batchGroupDialog"/);
    assert.match(html, /A \\u003c B/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.equal(vm.runInContext(script + '\nINITIAL_DOMAINS[0].groups', context), 'A < B');
});
