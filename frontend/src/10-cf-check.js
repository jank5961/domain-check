function cfDomainToAscii(value) {
    if (!/^[\p{L}\p{M}\p{N}.\-\u3002\uff0e\uff61]+$/u.test(value)) return null;
    try {
        const hostname = new URL(`https://${value}`).hostname.replace(/\.$/, '').toLowerCase();
        const labels = hostname.split('.');
        return hostname.length <= 253 && !/^\d+$/.test(labels.at(-1))
            && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? hostname : null;
    } catch {
        return null;
    }
}

function parsePublicSuffixList(text) {
    const rules = { exact: new Set(), wildcard: new Set(), exception: new Set() };
    for (const line of text.split('\n')) {
        const entry = line.trim();
        if (!entry || entry.startsWith('//')) continue;
        const kind = entry.startsWith('!') ? 'exception' : entry.startsWith('*.') ? 'wildcard' : 'exact';
        const rule = kind === 'exception' ? entry.slice(1) : kind === 'wildcard' ? entry.slice(2) : entry;
        const normalized = /^[a-z0-9.-]+$/.test(rule) ? rule : cfDomainToAscii(rule);
        if (normalized) rules[kind].add(normalized);
    }
    return rules;
}

function getPublicSuffix(domain, rules) {
    const parts = domain.split('.');
    let longest = null;
    for (let index = 0; index < parts.length; index++) {
        const tail = parts.slice(index).join('.');
        const parent = parts.slice(index + 1).join('.');
        if (rules.exception.has(tail)) return parent;
        if (!longest && (rules.exact.has(tail) || rules.wildcard.has(parent))) longest = tail;
    }
    return longest;
}

async function precheckCloudflare(domains, signal, onProgress = () => {}) {
    const response = await fetch('/api/cf-check/psl', { signal });
    if (!response.ok || response.redirected) throw new Error('无法读取官方 PSL，请确认仍在登录状态后重试。');
    const text = await response.text();
    const rules = parsePublicSuffixList(text);
    if (!rules.exact.has('com') || !rules.exact.has('net')) throw new Error('官方 PSL 内容异常，请稍后重试。');
    const version = /^\/\/ VERSION:\s*([^\r\n]+)/m.exec(text)?.[1]?.trim();
    const candidates = new Map();

    const results = [...new Set(domains)].map(input => {
        const domain = cfDomainToAscii(input.trim());
        if (!domain || !domain.includes('.')) return { domain: input, status: 'invalid' };
        const suffix = getPublicSuffix(domain, rules);
        if (!suffix) return { domain: input, status: 'unknown-suffix' };
        const apex = domain === suffix ? null : domain.split('.').slice(-suffix.split('.').length - 1).join('.');
        if (domain !== apex) return { domain: input, suffix, apex, status: 'not-apex' };

        const row = { domain: input, suffix, apex, status: 'dns-error' };
        if (!candidates.has(domain)) candidates.set(domain, []);
        candidates.get(domain).push(row);
        return row;
    });

    const names = [...candidates.keys()];
    for (let index = 0; index < names.length; index += 12) {
        signal?.throwIfAborted();
        onProgress(index, names.length);
        try {
            const dnsResponse = await fetch('/api/cf-check/dns', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ domains: names.slice(index, index + 12) }), signal,
            });
            if (!dnsResponse.ok || dnsResponse.redirected) continue;
            const { results: records } = await dnsResponse.json();
            for (const answer of records) {
                const { hasNS, hasSOA } = answer;
                const status = hasNS === null || hasSOA === null ? 'dns-error' : hasNS && hasSOA ? 'candidate' : 'dns-missing';
                for (const row of candidates.get(answer.domain) || []) Object.assign(row, { hasNS, hasSOA, status });
            }
        } catch (error) {
            if (signal?.aborted) throw error;
        }
    }
    signal?.throwIfAborted();
    return { results, version };
}

function initCfCheck() {
    const dialog = document.getElementById('cfCheckDialog');
    const status = document.getElementById('cfCheckStatus');
    const results = document.getElementById('cfCheckResults');
    const close = document.getElementById('cfCheckClose');
    let controller;

    document.getElementById('cfCheckBtn').addEventListener('click', async () => {
        const selected = getSelectedDomains();
        const domains = selected.length ? selected : currentFilteredDomains.map(record => record.domain);
        if (!domains.length) {
            showAlert('当前没有可检查的域名。');
            return;
        }

        controller = new AbortController();
        dialog.showModal();
        results.replaceChildren();
        close.textContent = '取消检查';
        status.textContent = `正在读取官方 PSL，将检查 ${domains.length} 个${selected.length ? '已勾选' : '筛选结果中的'}域名…`;
        try {
            const check = await precheckCloudflare(domains, controller.signal, (done, total) => {
                status.textContent = `正在查询 DNS，已检查 ${done} / ${total} 个候选域名。`;
            });
            renderCfCheckResults(results, check.results);
            status.textContent = `已检查 ${check.results.length} 个域名。PSL 版本 ${check.version || '未提供'}`;
        } catch (error) {
            status.textContent = controller.signal.aborted ? '已取消检查。' : error.message || '检查失败，请重试。';
        } finally {
            controller = undefined;
            close.textContent = '关闭';
        }
    });

    close.addEventListener('click', () => {
        if (controller) controller.abort();
        else dialog.close();
    });
    dialog.addEventListener('cancel', event => {
        if (controller) {
            event.preventDefault();
            controller.abort();
        }
    });
}

function renderCfCheckResults(container, results) {
    const labels = {
        candidate: '符合初筛条件', 'not-apex': 'PSL 未识别为独立根域名', 'unknown-suffix': '未匹配 PSL 后缀',
        'dns-missing': '缺少 NS 或 SOA', 'dns-error': 'DNS 查询未完成', invalid: '域名格式无效',
    };
    const table = document.createElement('table');
    const headings = table.createTHead().insertRow();
    for (const title of ['域名', '匹配后缀', 'PSL 识别的根域名', 'NS / SOA', '预检结果']) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = title;
        headings.append(th);
    }
    const body = table.createTBody();
    const dns = value => value === true ? '有' : value === false ? '无' : '—';
    for (const item of results) {
        const row = body.insertRow();
        for (const value of [item.domain, item.suffix || '—', item.apex || '—', `${dns(item.hasNS)} / ${dns(item.hasSOA)}`, labels[item.status]]) {
            row.insertCell().textContent = value;
        }
    }
    container.replaceChildren(table);
}
