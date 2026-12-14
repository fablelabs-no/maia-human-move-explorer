import assert from 'node:assert/strict';import test from 'node:test';import fs from 'node:fs';
const source=fs.readFileSync(new URL('../app/static/studio.js',import.meta.url),'utf8');
test('position preview wiring keeps ordinary preview separate and resets picker/flip state',()=>{
 assert.match(source,/positionControl\.hidden=!state\.positionView/);
 assert.match(source,/positionSelect\.onchange=.*state\.positionFlipped=null.*renderPreview/s);
 assert.match(source,/interactive:!state\.positionView/);
 assert.match(source,/state\.positionFlipped=\!\(state\.positionFlipped \?\? auto\)/);
 assert.match(source,/state\.positionView = false; state\.positionFlipped = null/);
 assert.match(source,/preview-position-control/);
});
