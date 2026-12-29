const BLOCK_BYTES = 4 * 1024 * 1024;
const KEPT_BLOCKS = 8;

/**
 * Reads a picked ZIP in large blocks. Android opens a picked file through its
 * provider for every read, about 70 ms each, and a ZIP takes several small
 * reads per file inside it. Only the last few blocks stay in memory, because a
 * Takeout ZIP can be gigabytes.
 */
export async function blockFileReader(file: Blob, blockBytes = BLOCK_BYTES, keptBlocks = KEPT_BLOCKS) {
  const { Reader } = await import('@zip.js/zip.js');
  const blocks = new Map<number, Promise<Uint8Array>>();
  const block = (index: number) => {
    const bytes = blocks.get(index) || file.slice(index * blockBytes, (index + 1) * blockBytes).arrayBuffer().then(buffer => new Uint8Array(buffer));
    // Last in the map is the most recently used.
    blocks.delete(index);
    blocks.set(index, bytes);
    bytes.catch(() => { if (blocks.get(index) === bytes) blocks.delete(index); });
    if (blocks.size > keptBlocks) blocks.delete(blocks.keys().next().value!);
    return bytes;
  };
  return new class extends Reader<Blob> {
    override size = file.size;
    override async readUint8Array(offset: number, length: number) {
      const end = Math.min(offset + length, file.size);
      const result = new Uint8Array(Math.max(0, end - offset));
      for (let at = offset; at < end;) {
        const index = Math.floor(at / blockBytes), start = at - index * blockBytes;
        const part = (await block(index)).subarray(start, start + end - at);
        if (!part.length) throw new Error('The file could not be read.');
        result.set(part, at - offset);
        at += part.length;
      }
      return result;
    }
  }(file);
}
