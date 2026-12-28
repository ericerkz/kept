// node --test src/app/utils/selection-bar.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectionBarTop } from './selection-bar.ts';

const place = (changes = {}) => selectionBarTop({ selectionTop: 400, selectionBottom: 424, barHeight: 40, viewTop: 0, viewBottom: 1000, touch: true, ...changes });

test('with a mouse the bar sits above the text, or below it at the top of the window', () => {
  assert.equal(place({ touch: false }), 352);
  assert.equal(place({ touch: false, selectionTop: 20, selectionBottom: 44 }), 52);
});

test('after a touch selection the bar leaves the Cut/Copy menu and the handles clear', () => {
  assert.equal(place(), 464, 'below the text and its handles');
  assert.equal(place({ viewBottom: 480 }), 280, 'above the system menu when a keyboard covers the space below');
  assert.equal(place({ selectionTop: 60, selectionBottom: 84 }), 12, 'above the text when the system menu has to go below it');
  assert.equal(place({ selectionTop: 20, selectionBottom: 44 }), 156, 'below the system menu at the very top');
});

test('the bar always stays in view', () => {
  assert.equal(place({ selectionTop: 90, selectionBottom: 960 }), 952, 'a selection filling the screen');
  assert.equal(place({ selectionTop: -500, selectionBottom: 1500 }), 952);
  assert.equal(place({ touch: false, selectionTop: -500, selectionBottom: 1500 }), 952);
});
