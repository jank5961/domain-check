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
        currentGroup: '工作', currentSearchTerm: '私人', currentStatusFilter: '',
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

test('public template renders group labels with special characters as data', () => {
    const context = vm.createContext({ HTML_CSS: '', HTML_JS: '' });
    const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'index.js'), 'utf8');
    vm.runInContext(source.replace(/^import .*;\r?$/gm, '').replace(/export /g, ''), context);
    const domains = [{ domain: '*****.com', groups: 'A < B' }];
    const html = context.HTML_TEMPLATE('Test', '', '', '', '', '', false, domains);
    assert.match(html, /A \\u003c B/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.equal(vm.runInContext(script + '\nINITIAL_DOMAINS[0].groups', context), 'A < B');
});
