import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTelegramText } from './render.ts';

test('long answers move intact Markdown blocks to the next part without altering text', {timeout:5000},()=>{
  const intro='a'.repeat(3495)+'\n\n';
  for (const block of ['## Costs\n\n| Item | Price |\n| --- | --- |\n| Tea | $2 |', '```ts\nconst a=1;\n\nconst b=2;\n```', '~~~\r\ncode\r\n~~~']) {
    const parts=splitTelegramText(intro+block);
    assert.equal(parts.join(''),intro+block);
    assert.deepEqual(parts,[intro,block]);
  }
});
