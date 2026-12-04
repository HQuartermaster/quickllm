/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    zip.js
    Portable chat archive writer.
*/
const ENCODER = new TextEncoder();
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/*
    createZip: Write a UTF-8, uncompressed ZIP archive with CRC validation.
*/
export function createZip(entries) {
  const local_parts = [];
  const directory_parts = [];
  let offset = 0;
  let directory_size = 0;
  for (const [path, content] of entries) {
    const name = ENCODER.encode(path);
    const bytes = typeof content === "string" ? ENCODER.encode(content) : content;
    const checksum = crc32(bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x800, true);
    local.setUint16(12, 33, true);
    local.setUint32(14, checksum, true);
    local.setUint32(18, bytes.length, true);
    local.setUint32(22, bytes.length, true);
    local.setUint16(26, name.length, true);
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, 20, true);
    new Uint8Array(record.buffer, 6, 26).set(new Uint8Array(local.buffer, 4, 26));
    record.setUint32(38, path.endsWith("/") ? 0x10 : 0, true);
    record.setUint32(42, offset, true);
    local_parts.push(local.buffer, name, bytes);
    directory_parts.push(record.buffer, name);
    offset += 30 + name.length + bytes.length;
    directory_size += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directory_size, true);
  end.setUint32(16, offset, true);
  return new Blob([...local_parts, ...directory_parts, end.buffer], { type: "application/zip" });
}
