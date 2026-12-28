const fs = require('node:fs');
const { BlobReader, ZipReader } = require('@zip.js/zip.js');
const { readTakeoutEntries, findKeepJsonEntries } = require('../shared/takeout-notes');

// Read from disk rather than loading the whole archive into memory.
async function readTakeoutZip(filename, limits) {
  const reader = new ZipReader(new BlobReader(await fs.openAsBlob(filename)), {
    useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true
  });
  try {
    const entries = (await readTakeoutEntries(reader, limits))
      .map(entry => ({ ...entry, getData: async () => Buffer.from((await entry.getData()).buffer) }));
    return { entries, close: () => reader.close() };
  } catch (error) {
    await reader.close();
    throw error;
  }
}

module.exports = { readTakeoutZip, findKeepJsonEntries };
