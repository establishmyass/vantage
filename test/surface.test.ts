import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monospaceTables } from '../src/surface.ts';
import { telegramHtml } from '../src/telegram.ts';

test('Markdown tables become aligned columns for apps that show no tables', () => {
  const table = '| Item | **Count** |\n|:---|---:|\n| Apples | 3 |\n| `Kiwis` | 12 |';
  assert.equal(monospaceTables(`Stock:\n\n${table}\n\nDone.`), 'Stock:\n\n```\nItem    Count\nApples  3\nKiwis   12\n```\n\nDone.');
  assert.equal(monospaceTables('Item | Count\n--- | ---\nApples | 3'), '```\nItem    Count\nApples  3\n```', 'the outer pipes are optional');
  assert.equal(monospaceTables('```\n| a | b |\n|---|---|\n```'), '```\n| a | b |\n|---|---|\n```', 'a table in a code block stays as written');
  assert.equal(monospaceTables('a | b\n\n---'), 'a | b\n\n---', 'a line with a pipe and a rule is no table');
  assert.equal(telegramHtml(`**Stock**\n${table}`), '<b>Stock</b>\n<pre>Item    Count\nApples  3\nKiwis   12\n</pre>');
});
