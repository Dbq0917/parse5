#!/usr/bin/env node
// The known-correct baseline from the brief: parse the WHOLE file with
// parse5's full tree builder and read the table from the DOM. It produces the
// authoritative order/note records (and is the high-memory path that dies
// under a 420MB cap), so the streaming solution is compared against it.

import fs from 'node:fs';
import { parse } from 'parse5';
import { detectColumnMapping } from '../scripts/order-preview.mjs';

function peakRssMb(maxRssRaw) {
    // ru_maxrss is KiB on Linux and bytes on macOS.
    return maxRssRaw > 10_000_000 ? maxRssRaw / 1024 / 1024 : maxRssRaw / 1024;
}

function parseArgs(argv) {
    const positional = [];
    const options = { orderColumn: process.env.ORDER_COL || undefined, noteColumn: process.env.NOTE_COL || undefined };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--metrics-out') options.metricsOut = argv[++i];
        else if (arg === '--order-col') options.orderColumn = argv[++i];
        else if (arg === '--note-col') options.noteColumn = argv[++i];
        else positional.push(arg);
    }
    return { input: positional[0], out: positional[1], options };
}

function textContent(node) {
    if (node.nodeName === '#text') return node.value ?? '';
    if (!Array.isArray(node.childNodes)) return '';
    let text = '';
    for (const child of node.childNodes) text += textContent(child);
    return text;
}

function collectElements(node, tagName, output = []) {
    if (node.tagName === tagName) output.push(node);
    if (Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) collectElements(child, tagName, output);
    }
    return output;
}

function cellTexts(row) {
    const ordered = [];
    const walk = (node) => {
        if (node.tagName === 'td' || node.tagName === 'th') {
            ordered.push(textContent(node));
            return;
        }
        if (Array.isArray(node.childNodes)) for (const child of node.childNodes) walk(child);
    };
    walk(row);
    return ordered;
}

function main() {
    const { input, out, options } = parseArgs(process.argv.slice(2));
    if (!input || !out) {
        process.stderr.write('usage: reference-dump.mjs <input.html> <out.jsonl> [--metrics-out path]\n');
        process.exit(2);
    }

    const startedAt = performance.now();
    const html = fs.readFileSync(input, 'utf8');
    const document = parse(html);
    const rows = collectElements(document, 'tr');

    const allCells = rows.map(cellTexts);
    let mapping = null;
    let dataStart = 0;
    if (allCells.length > 0) {
        mapping = detectColumnMapping(allCells[0], options);
        const firstIsHeader =
            mapping.source === 'header' ||
            allCells[0].some((cell) => /订单号|订单编号|单号|备注|note|remark/i.test(String(cell)));
        if (firstIsHeader) dataStart = 1;
    }
    if (!mapping) mapping = { orderIndex: 0, noteIndex: allCells[0]?.length - 1 ?? 1, source: 'positional' };

    const writeStream = fs.createWriteStream(out, { encoding: 'utf8' });
    let count = 0;
    for (let r = dataStart; r < allCells.length; r += 1) {
        const cells = allCells[r];
        count += 1;
        const record = {
            i: count,
            orderNo: cells[mapping.orderIndex] ?? '',
            note: mapping.noteIndex >= 0 ? (cells[mapping.noteIndex] ?? '') : '',
        };
        writeStream.write(`${JSON.stringify(record)}\n`);
    }
    writeStream.end();

    const elapsedMs = performance.now() - startedAt;
    const metrics = {
        event: 'reference-result',
        input,
        mode: 'parse5-full-dom',
        inputChars: html.length,
        trCount: rows.length,
        rows: count,
        columnMapping: mapping,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        peakRssMb: Number(peakRssMb(process.resourceUsage().maxRSS).toFixed(2)),
        heapUsedMb: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)),
    };
    if (options.metricsOut) fs.writeFileSync(options.metricsOut, `${JSON.stringify(metrics, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(metrics)}\n`);
}

main();
