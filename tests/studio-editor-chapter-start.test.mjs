import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../app/static/studio.js', import.meta.url), 'utf8');

test('editor chapter selection enters only a sole marked question and orients to its mover', () => {
  assert.match(source, /const prompts = view === 'editor'[\s\S]*studioPositionPrompts\(\{ \.\.\.next, chapterSources: undefined \}\)\.positions/);
  assert.match(source, /const question = prompts\.length === 1 \? prompts\[0\] : null/);
  assert.match(source, /setEffectivePosition\(next, question\?\.id \?\? null\)/);
  assert.match(source, /if \(view === 'editor'\) state\.flipped = question\?\.sideToMove === 'black'/);
});
