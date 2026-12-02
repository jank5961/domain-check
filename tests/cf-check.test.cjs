const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const fixture = '// VERSION: 2026-12-02\ncom\nnet\nuk\nco.uk\n*.ck\n!www.ck\n// ===BEGIN PRIVATE DOMAINS===\nggff.net\n公司.cn\n';
function load(fetch, source = '../frontend/src/10-cf-check.js') {
    const file = path.join(__dirname, source);
    assert.ok(fs.existsSync(file), 'Cloudflare precheck module should exist');
    const context = vm.createContext({ URL, URLSearchParams, AbortSignal, Response, fetch });
    vm.runInContext(fs.readFileSync(file, 'utf8').replace(/^export /gm, ''), context);
    return context;
}

test('PSL matches private, wildcard, exception, and international suffixes', () => {
    const context = load();
    const rules = context.parsePublicSuffixList(fixture);
    assert.equal(context.getPublicSuffix('demo.ggff.net', rules), 'ggff.net');
    assert.equal(context.getPublicSuffix('demo.co.uk', rules), 'co.uk');
    assert.equal(context.getPublicSuffix('a.b.ck', rules), 'b.ck');
    assert.equal(context.getPublicSuffix('www.ck', rules), 'ck');
    assert.equal(context.getPublicSuffix('demo.xn--55qx5d.cn', rules), 'xn--55qx5d.cn');
    assert.equal(context.getPublicSuffix('demo.invalid', rules), null);
});

test('Worker rejects upstream redirects using the edge runtime redirect mode', async () => {
    const modes = [];
    const worker = load(async (url, options) => {
        const mode = options.redirect;
        modes.push(mode);
        if (mode === 'error') throw new TypeError('Unsupported redirect mode in workerd');
        return Response.redirect('https://example.com/other');
    }, '../src/api/cf-check.js');
    const psl = await worker.getPublicSuffixList({ request: new Request('https://local.test/api/cf-check/psl') });
    assert.equal(psl.status, 503);
    const dns = await worker.checkDomainDns({ request: new Request('https://local.test/api/cf-check/dns', {
        method: 'POST', body: JSON.stringify({ domains: ['example.com'] }),
    }) });
    assert.deepEqual((await dns.json()).results, [{ domain: 'example.com', hasNS: null, hasSOA: null }]);
    assert.deepEqual(modes, ['manual', 'manual', 'manual']);
});

test('precheck separates suffix mismatch, valid zone DNS, no records, and query errors', async () => {
    const lookups = [];
    const worker = load(async url => {
        const parsed = new URL(url);
        if (parsed.hostname === 'publicsuffix.org') return new Response(fixture);
        const domain = parsed.searchParams.get('name');
        const type = Number(parsed.searchParams.get('type'));
        lookups.push(domain);
        if (domain === 'broken.com') return Response.json({ Status: 2 });
        const name = domain === 'missing.com' ? 'com' : domain;
        return Response.json({ Status: 0, Answer: [{ name: `${name}.`, type }] });
    }, '../src/api/cf-check.js');
    const context = load((url, init) => {
        const request = new Request(`https://local.test${url}`, init);
        return url.endsWith('/psl') ? worker.getPublicSuffixList({ request }) : worker.checkDomainDns({ request });
    });
    const result = await context.precheckCloudflare(['host.example.net', 'demo.ggff.net', 'missing.com', 'broken.com', 'invalid']);
    assert.deepEqual(Array.from(result.results, row => row.status), ['not-apex', 'candidate', 'dns-missing', 'dns-error', 'invalid']);
    assert.equal(result.version, '2026-12-02');
    assert.equal(result.results[0].apex, 'example.net');
    assert.equal(result.results[1].suffix, 'ggff.net');
    assert.equal(lookups.includes('host.example.net'), false);
});

test('browser sends public DNS requests in batches of at most 12 domains', async () => {
    const batches = [];
    const context = load(async (url, options) => {
        if (url.endsWith('/psl')) return new Response(fixture);
        const { domains } = JSON.parse(options.body);
        batches.push(domains.length);
        return Response.json({ results: domains.map(domain => ({ domain, hasNS: true, hasSOA: true })) });
    });
    const domains = Array.from({ length: 25 }, (_, i) => `test-${i}.com`);
    const { results } = await context.precheckCloudflare(domains);
    assert.deepEqual(batches, [12, 12, 1]);
    assert.equal(results.filter(row => row.status === 'candidate').length, 25);
});

test('Worker limits one DNS request to 24 lookups and six concurrent connections', async () => {
    let running = 0;
    let busiest = 0;
    let calls = 0;
    const worker = load(async () => {
        running++;
        calls++;
        busiest = Math.max(busiest, running);
        await new Promise(resolve => setTimeout(resolve, 1));
        running--;
        return Response.json({ Status: 3 });
    }, '../src/api/cf-check.js');
    const request = domains => new Request('https://local.test/api/cf-check/dns', {
        method: 'POST', body: JSON.stringify({ domains }),
    });
    const domains = Array.from({ length: 13 }, (_, index) => `test-${index}.com`);
    assert.equal((await worker.checkDomainDns({ request: request(domains) })).status, 400);
    assert.equal(calls, 0);
    const response = await worker.checkDomainDns({ request: request(domains.slice(0, 12)) });
    assert.equal((await response.json()).results.length, 12);
    assert.equal(calls, 24);
    assert.equal(busiest, 6);
});
