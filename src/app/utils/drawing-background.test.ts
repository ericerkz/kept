// node --test src/app/utils/drawing-background.test.ts
// Reopening a drawing only removes a white page from old flattened exports.
// Current drawings are transparent, and white strokes in them must be kept.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { drawingHasTransparency } from './drawing-background.ts';

const px = (...pixels: number[][]) => Uint8ClampedArray.from(pixels.flat());

test('a transparent drawing with white ink is recognised as transparent', () => {
  const white = [255, 255, 255, 255], empty = [0, 0, 0, 0];
  assert.equal(drawingHasTransparency(px(empty, white, empty)), true);
});

test('an old export flattened onto white has no transparent pixel', () => {
  const white = [255, 255, 255, 255], black = [0, 0, 0, 255];
  assert.equal(drawingHasTransparency(px(white, black, white)), false);
});

test('anti-aliased stroke edges count as transparency', () => {
  assert.equal(drawingHasTransparency(px([0, 0, 0, 255], [0, 0, 0, 128])), true);
});

// Exercise the real editor loader, including its canvas writes, rather than
// only the transparency predicate. Pixel buffers stand in for decoded PNGs.
function reopenDrawing(pixels: Uint8ClampedArray): Uint8ClampedArray {
  const source = readFileSync('src/app/components/input/input.component.ts', 'utf8');
  const start = source.indexOf('  private drawStoredDrawingImage(');
  assert.ok(start >= 0);
  const method = source.slice(start, source.indexOf('\n  }', start) + 4);
  let decoded = pixels.slice();
  let output = new Uint8ClampedArray(pixels.length);
  const temp = { width: 0, height: 0, getContext: () => ({
    drawImage: () => { decoded = pixels.slice(); },
    getImageData: () => ({ data: decoded.slice() }),
    putImageData: (image: { data: Uint8ClampedArray }) => { decoded = image.data.slice(); }
  }) };
  const context = vm.createContext({ drawingHasTransparency,
    document: { createElement: () => temp } });
  vm.runInContext(stripTypeScriptTypes(`class Editor { ${method} } globalThis.editor = new Editor();`), context);
  context.editor.drawStoredDrawingImage({
    canvas: { width: pixels.length / 4, height: 1 },
    clearRect: () => { output.fill(0); },
    drawImage: () => { output = decoded.slice(); }
  }, { naturalWidth: pixels.length / 4, naturalHeight: 1 });
  return output;
}

test('editor loader preserves white strokes and translucent edges across repeated reopen/save', () => {
  const original = px([0, 0, 0, 0], [255, 255, 255, 255], [250, 250, 250, 128], [0, 0, 0, 255]);
  assert.deepEqual(reopenDrawing(reopenDrawing(original)), original);
});

test('editor loader still removes a flattened white page while retaining dark ink', () => {
  const restored = reopenDrawing(px([255, 255, 255, 255], [0, 0, 0, 255]));
  assert.equal(restored[3], 0);
  assert.deepEqual([...restored.slice(4)], [0, 0, 0, 255]);
});
