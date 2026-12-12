# Order preview acceptance

This directory verifies the streaming order-table importer in
`scripts/order-preview.mjs` against the whole-file parse5 reference.

```bash
npm run verify:order
```

The check generates a deterministic 249341-row, ~31.6 MiB adversarial order
file under the system temp directory. It covers:

- row count and row order identical to the whole-file parse5 DOM parse;
- notes identical character-for-character, including `&nbsp;`, numeric
  references and bare ampersands split across IO chunks;
- 4KB, 256KB and 4MB chunk sizes producing the same records;
- zero adjacent order-number inversions and zero half-entity tails;
- peak RSS below 380MB (hard cap 420MB) while running with
  `--max-old-space-size=420`;
- processing median below 1.6s and worst below 1.9s;
- identical ordered rows through the optional `node:sqlite` sink.

Set `ORDER_FILE=/path/to/orders.html` to verify an external file instead.
