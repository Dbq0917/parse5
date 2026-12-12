import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const TASK_UID = 'reczz28jqTbj8A0G';
export const EXPECTED_ROWS = 249341;
export const FIXTURE_DIR = path.join(os.tmpdir(), `order-preview-${TASK_UID}`);

// Entity canaries: raw HTML as it appears in the order file and the exact
// decoded character the whole-file parser must produce in the note column.
export const ENTITY_CANARIES = [
    { raw: '&nbsp;', value: '\u00a0' },
    { raw: '&#160;', value: '\u00a0' },
    { raw: '&ensp;', value: '\u2002' },
    { raw: '&#x4e2d;', value: '中' },
    { raw: '&#x4E2D;', value: '中' },
    { raw: '&amp;', value: '&' },
    { raw: '&lt;', value: '<' },
    { raw: '&gt;', value: '>' },
    { raw: '&quot;', value: '"' },
    { raw: '&#39;', value: "'" },
    { raw: '&copy;', value: '©' },
    { raw: '&mdash;', value: '—' },
    { raw: '&times;', value: '×' },
    { raw: '&reg;', value: '®' },
    { raw: '&hellip;', value: '…' },
];

const PHRASES = [
    '加急发货',
    '易碎轻放',
    '周一派送',
    '顺丰包邮',
    '含赠品',
    '已付款',
    '电话联系',
    '冷链直达',
    '发票随货',
    '勿放驿站',
    '核对地址',
    '老客优先',
];

export function mulberry32(seed) {
    let state = seed >>> 0;
    return function random() {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function orderNumberForIndex(index) {
    // 18-digit, zero-padded and strictly monotonic as strings and numbers.
    return `20261212${String(index + 1).padStart(10, '0')}`;
}

function buildNote(index, random, budgetBase = 40, budgetSpan = 30) {
    const htmlParts = [];
    const textParts = [];

    if (random() < 0.72) {
        const phrase = PHRASES[Math.floor(random() * PHRASES.length)];
        htmlParts.push(phrase);
        textParts.push(phrase);
    }

    const entityCount = random() < 0.85 ? 1 + (random() < 0.18 ? 1 : 0) : 0;
    for (let e = 0; e < entityCount; e += 1) {
        const entity = ENTITY_CANARIES[Math.floor(random() * ENTITY_CANARIES.length)];
        const atFront = random() < 0.25;
        if (atFront) {
            htmlParts.unshift(entity.raw);
            textParts.unshift(entity.value);
        } else {
            htmlParts.push(entity.raw);
            textParts.push(entity.value);
        }
    }

    if (index % 61 === 0) {
        // Dense entity tail: several references back-to-back, so a fixed byte
        // cut that lands here leaves classic half-entity tails in a naive
        // per-chunk parser (&nbs / &# / &).
        const tail = ['&nbsp;', '&#x4e2d;', '&amp;'];
        for (const raw of tail) {
            const canary = ENTITY_CANARIES.find((item) => item.raw === raw);
            htmlParts.push(raw);
            textParts.push(canary.value);
        }
    }

    if (index % 97 === 0) {
        htmlParts.push(' A & B ');
        textParts.push(' A & B ');
    }

    const coreHtml = htmlParts.join('');
    const coreBytes = Buffer.byteLength(coreHtml, 'utf8');
    const budget = budgetBase + Math.floor(random() * budgetSpan);
    let filler = '';
    const need = budget - coreBytes;
    if (need > 0) {
        const chineseCount = Math.floor(need / 3);
        const asciiCount = need - chineseCount * 3;
        filler = '补'.repeat(chineseCount) + '.'.repeat(asciiCount);
    }

    return { html: coreHtml + filler, text: textParts.join('') + filler };
}

export function generateFixture({
    dir = FIXTURE_DIR,
    rows = EXPECTED_ROWS,
    seed = 20261212,
    noteBudgetBase = 40,
    noteBudgetSpan = 30,
} = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const htmlPath = path.join(dir, 'orders.html');
    const expectedPath = path.join(dir, 'expected.jsonl');
    const random = mulberry32(seed);

    const head = [
        '<!DOCTYPE html>',
        '<html lang="zh-CN">',
        '<head><meta charset="utf-8"><title>订单预览</title></head>',
        '<body>',
        '<table id="orders" class="order-table">',
        '<thead>',
        '<tr><th>序号</th><th>订单号</th><th>金额(分)</th><th>备注</th></tr>',
        '</thead>',
        '<tbody>',
        '',
    ].join('\n');

    const tail = ['</tbody>', '</table>', '</body>', '</html>', ''].join('\n');

    const lines = new Array(rows);
    const expectedLines = new Array(rows);
    for (let index = 0; index < rows; index += 1) {
        const orderNo = orderNumberForIndex(index);
        const amount = `${1000 + Math.floor(random() * 900000)}.${String(Math.floor(random() * 100)).padStart(2, '0')}`;
        const note = buildNote(index, random, noteBudgetBase, noteBudgetSpan);
        const sequence = index + 1;
        lines[index] = `<tr><td>${sequence}</td><td>${orderNo}</td><td>${amount}</td><td>${note.html}</td></tr>`;
        expectedLines[index] = JSON.stringify({ i: sequence, orderNo, note: note.text });
    }

    const html = `${head}${lines.join('\n')}\n${tail}`;
    fs.writeFileSync(htmlPath, html, 'utf8');
    fs.writeFileSync(expectedPath, `${expectedLines.join('\n')}\n`, 'utf8');

    const bytes = fs.statSync(htmlPath).size;
    return { htmlPath, expectedPath, rows, bytes };
}

export function ensureFixture() {
    const external = process.env.ORDER_FILE ? path.resolve(process.env.ORDER_FILE) : null;
    if (external && fs.existsSync(external)) {
        return { inputPath: external, expectedPath: null, generated: false, bytes: fs.statSync(external).size };
    }
    const fixture = generateFixture();
    return {
        inputPath: fixture.htmlPath,
        expectedPath: fixture.expectedPath,
        rows: fixture.rows,
        bytes: fixture.bytes,
        generated: true,
    };
}
