const PSL_URL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const DNS_URL = 'https://cloudflare-dns.com/dns-query';

export async function getPublicSuffixList({ request }) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    try {
        const response = await fetch(PSL_URL, {
            cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 86400, '300-599': 0 } },
            redirect: 'manual',
            signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) throw new Error('PSL download failed');
        return new Response(response.body, { headers: {
            'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, max-age=900',
        } });
    } catch {
        return Response.json({ error: '无法读取官方 PSL，请稍后重试。' }, { status: 503 });
    }
}

async function hasDnsRecord(domain, type) {
    const url = new URL(DNS_URL);
    url.search = new URLSearchParams({ name: domain, type }).toString();
    const response = await fetch(url, {
        headers: { Accept: 'application/dns-json' }, redirect: 'manual', signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) throw new Error('DNS request failed');
    const result = await response.json();
    if (result.Status === 3) return false;
    if (result.Status !== 0 || result.TC) throw new Error('DNS query failed');
    return (result.Answer || []).some(record => record.type === type
        && record.name.replace(/\.$/, '').toLowerCase() === domain);
}

async function checkDns(domain) {
    const [ns, soa] = await Promise.allSettled([hasDnsRecord(domain, 2), hasDnsRecord(domain, 6)]);
    return {
        domain,
        hasNS: ns.status === 'fulfilled' ? ns.value : null,
        hasSOA: soa.status === 'fulfilled' ? soa.value : null,
    };
}

export async function checkDomainDns({ request }) {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const body = await request.json().catch(() => null);
    const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (!Array.isArray(body?.domains) || !body.domains.length || body.domains.length > 12
        || body.domains.some(domain => typeof domain !== 'string' || domain.length > 253 || !hostname.test(domain))) {
        return Response.json({ error: '每次请求可检查 1 到 12 个有效域名。' }, { status: 400 });
    }

    const domains = [...new Set(body.domains)];
    const results = [];
    for (let index = 0; index < domains.length; index += 3) {
        results.push(...await Promise.all(domains.slice(index, index + 3).map(checkDns)));
    }
    return Response.json({ results });
}
