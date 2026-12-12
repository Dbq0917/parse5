<p align="center">
    <a href="https://github.com/inikulin/parse5">
        <img src="https://raw.github.com/inikulin/parse5/master/media/logo.png" alt="parse5" />
    </a>
</p>

<p align="center">
<i>HTML parsing/serialization toolset for Node.js. <a href="https://html.spec.whatwg.org/multipage/">WHATWG HTML Living Standard (aka HTML5)</a>-compliant.</i>
</p>

<p align="center">
  <a href="https://github.com/inikulin/parse5/actions/workflows/nodejs-test.yml"><img alt="Build Status" src="https://github.com/inikulin/parse5/actions/workflows/nodejs-test.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/parse5"><img alt="NPM Version" src="https://img.shields.io/npm/v/parse5.svg"></a>
  <a href="https://npmjs.org/package/parse5"><img alt="Downloads" src="https://img.shields.io/npm/dm/parse5.svg"></a>
  <a href="https://npmjs.org/package/parse5"><img alt="Downloads total" src="https://img.shields.io/npm/dt/parse5.svg"></a>
  <a href="https://coveralls.io/github/inikulin/parse5"><img alt="Coverage" src="https://img.shields.io/coveralls/github/inikulin/parse5/master"></a>
</p>

<p align="center">
<b><i>parse5</i></b> provides nearly everything you may need when dealing with HTML. It's the fastest spec-compliant HTML parser
for Node to date. It parses HTML the way the latest version of your browser does. It has proven itself reliable in such projects
as <a href="https://github.com/tmpvar/jsdom">jsdom</a>, <a href="https://angular.io">Angular</a>,
<a href="https://lit.dev">Lit</a>, <a href="https://github.com/cheeriojs/cheerio">Cheerio</a>,
<a href="https://github.com/rehypejs/rehype">rehype</a> and many more.
</p>

---

<p align="center">
  <a href="https://github.com/inikulin/parse5/tree/master/docs/list-of-packages.md">List of parse5 toolset packages</a>
</p>

## Streaming order preview

`scripts/order-preview.mjs` imports a large HTML order table without building a
DOM. It feeds byte chunks to one persistent parse5 tokenizer, so a tag, a UTF-8
sequence or an HTML character reference split across chunks is completed by
the tokenizer instead of being emitted as truncated text.

```bash
npm run order-preview -- orders.html --out orders.jsonl
npm run order-preview -- orders.html --out orders.jsonl --db orders.sqlite
```

Each output line is `{"i":1,"orderNo":"...","note":"..."}`. Rows are written as
they complete; the importer keeps only the current row, so peak memory stays
flat for files with hundreds of thousands of rows. The order and note columns
are detected from the table header and can be forced with `--order-col` and
`--note-col`.

`npm run verify:order` generates a deterministic 249341-row, ~31.6MiB
adversarial fixture and checks row count, row order, decoded notes, chunk-size
independence, peak RSS and processing time against the whole-file parse5
reference. See `task-verify/README.md`.

<p align="center">
  <a href="https://astexplorer.net/#/1CHlCXc4n4">Online playground</a>
</p>

<p align="center">
  <a href="https://github.com/inikulin/parse5/releases">Changelog</a>
</p>
</p>
