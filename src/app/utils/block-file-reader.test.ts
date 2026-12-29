import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { BlobReader, BlobWriter, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { blockFileReader } from './block-file-reader.ts';

function counted(blob: Blob) {
  let reads = 0;
  const slice = blob.slice.bind(blob);
  blob.slice = (...args) => { reads++; return slice(...args); };
  return { blob, reads: () => reads };
}

test('any range matches the file, across blocks and past its end', async () => {
  const bytes = randomBytes(10_007);
  const reader = await blockFileReader(new Blob([bytes]), 1000, 3);
  assert.equal(reader.size, bytes.length);
  for (const [offset, length] of [[0, 10], [990, 20], [0, 10_007], [2500, 4000], [10_000, 500], [10_007, 5], [999, 1], [1000, 1000]]) {
    assert.deepEqual(Buffer.from(await reader.readUint8Array(offset, length)), bytes.subarray(offset, offset + length));
  }
});

test('repeated reads use the kept blocks, and old ones are dropped', async () => {
  const file = counted(new Blob([randomBytes(5000)]));
  const reader = await blockFileReader(file.blob, 1000, 2);
  for (const offset of [0, 1000, 10, 1010, 0]) await reader.readUint8Array(offset, 5);
  assert.equal(file.reads(), 2);
  await reader.readUint8Array(2000, 5); // drops block 1, the least recently used
  await reader.readUint8Array(0, 5);
  assert.equal(file.reads(), 3);
  await reader.readUint8Array(1000, 5);
  assert.equal(file.reads(), 4);
});

test('a failed read is reported and can be tried again', async () => {
  const blob = new Blob([randomBytes(100)]);
  const slice = blob.slice.bind(blob);
  let fail = true;
  blob.slice = (...args) => { if (!fail) return slice(...args); return { arrayBuffer: () => Promise.reject(new Error('gone')) } as unknown as Blob; };
  const reader = await blockFileReader(blob, 50, 2);
  await assert.rejects(reader.readUint8Array(0, 10), /gone/);
  fail = false;
  assert.equal((await reader.readUint8Array(0, 10)).length, 10);
});

test('a ZIP of many files gives the same contents with a handful of reads', async () => {
  const writer = new ZipWriter(new BlobWriter());
  for (let index = 0; index < 200; index++) await writer.add(`${index}.bin`, new Uint8ArrayReader(randomBytes(index % 10 ? 300 : 50_000)));
  const file = counted(await writer.close());
  const contents = async (reader: ConstructorParameters<typeof ZipReader>[0]) => {
    const zip = new ZipReader(reader, { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true });
    const result: string[] = [];
    for await (const entry of zip.getEntriesGenerator()) if (!entry.directory) result.push(entry.filename + Buffer.from(await entry.getData(new Uint8ArrayWriter())).toString('hex'));
    return result;
  };
  const expected = await contents(new BlobReader(file.blob));
  const direct = file.reads();
  assert.deepEqual(await contents(await blockFileReader(file.blob)), expected);
  assert.ok(file.reads() - direct <= 1, `${file.reads() - direct} reads, instead of ${direct}`);
});
