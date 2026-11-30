// Small ZIP writer for already-compressed local outputs (JPEG/PNG pages).
import { t } from './i18n.js';
import { MAX_PDF_PAGES, MAX_ZIP_BYTES } from './limits.js';

export { MAX_ZIP_BYTES } from './limits.js';
const table = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

async function crc32(blob, signal) {
  let value = 0xffffffff;
  const reader = blob.stream().getReader();
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value: chunk } = await reader.read();
      if (done) break;
      for (const byte of chunk) value = table[(value ^ byte) & 255] ^ (value >>> 8);
    }
  } finally {
    if (signal.aborted) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return (value ^ 0xffffffff) >>> 0;
}

async function encryptedZipBlobs(entries, signal, password) {
  const { BlobReader, BlobWriter, ZipWriter } = await import('../vendor/generated/zip-vendor.js');
  signal.throwIfAborted();
  const writer = new ZipWriter(new BlobWriter('application/zip'), {
    password,
    encryptionStrength: 3,
    level: 0,
    signal,
    useWebWorkers: false,
  });
  for (const { name, blob } of entries) {
    signal.throwIfAborted();
    await writer.add(name, new BlobReader(blob), { signal });
  }
  signal.throwIfAborted();
  return writer.close();
}

function zipError(key) {
  const error = new Error(t(key));
  error.handledZipError = true;
  return error;
}

function safeZipEntryName(name) {
  const normalized = String(name).replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (!normalized || normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)
    || segments.some((segment) => !segment || segment === '.' || segment === '..')
    || /[\0-\x1f\x7f]/.test(normalized)) throw zipError('zipUnsafeEntry');
  return normalized;
}

export async function unlockZip(source, password, signal) {
  const { BlobReader, BlobWriter, ERR_ENCRYPTED, ERR_INVALID_PASSWORD, ERR_UNSAFE_FILENAME, ZipReader } = await import('../vendor/generated/zip-vendor.js');
  signal.throwIfAborted();
  const reader = new ZipReader(new BlobReader(source), {
    password,
    checkAuthenticationCode: true,
    checkCrc32: true,
    strictness: 'strict',
    useWebWorkers: false,
  });
  try {
    const entries = await reader.getEntries({ checkAmbiguity: true, filenameValidation: 'strict' });
    const files = entries.filter((entry) => !entry.directory);
    if (!files.length) throw zipError('zipEmpty');
    if (files.length > MAX_PDF_PAGES) throw zipError('zipTooManyEntries');
    if (!files.some((entry) => entry.encrypted)) throw zipError('zipNotEncrypted');
    const names = new Set();
    const safeEntries = [];
    let totalSize = 0;
    for (const entry of files) {
      const name = safeZipEntryName(entry.filename);
      if (entry.symlink || names.has(name)) throw zipError('zipUnsafeEntry');
      names.add(name);
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) throw zipError('zipReadError');
      totalSize += entry.uncompressedSize;
      if (entry.uncompressedSize > MAX_ZIP_BYTES || totalSize > MAX_ZIP_BYTES) throw zipError('zipExtractTooLarge');
      safeEntries.push({ entry, name });
    }
    const output = [];
    for (const { entry, name } of safeEntries) {
      signal.throwIfAborted();
      const blob = await entry.getData(new BlobWriter(), {
        password,
        checkAuthenticationCode: true,
        checkCrc32: true,
        checkOverlappingEntry: true,
        signal,
        strictness: 'strict',
      });
      if (blob.size !== entry.uncompressedSize) throw zipError('zipReadError');
      output.push({ name, blob });
    }
    return output;
  } catch (error) {
    if (error?.message === ERR_INVALID_PASSWORD || error?.message === ERR_ENCRYPTED) throw zipError('zipWrongPassword');
    if (error?.message === ERR_UNSAFE_FILENAME) throw zipError('zipUnsafeEntry');
    if (error?.handledZipError) throw error;
    throw zipError('zipReadError');
  } finally {
    await reader.close().catch(() => {});
  }
}

export async function zipBlobs(entries, signal, { password = '' } = {}) {
  if (entries.length > MAX_PDF_PAGES) throw new Error(t('tooManyPages'));
  let totalSize = 0;
  for (const { blob } of entries) {
    totalSize += blob.size;
    if (blob.size > MAX_ZIP_BYTES || totalSize > MAX_ZIP_BYTES) throw new Error(t('zipTooLarge'));
  }
  if (password) return encryptedZipBlobs(entries, signal, password);
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, blob } of entries) {
    signal.throwIfAborted();
    const filename = encoder.encode(name);
    if (filename.length > 65535 || offset + blob.size > MAX_ZIP_BYTES) throw new Error(t('zipTooLarge'));
    const checksum = await crc32(blob, signal);
    const header = new ArrayBuffer(30);
    const local = new DataView(header);
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filenames
    local.setUint32(14, checksum, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, filename.length, true);
    parts.push(header, filename, blob);

    const record = new ArrayBuffer(46);
    const directory = new DataView(record);
    directory.setUint32(0, 0x02014b50, true);
    directory.setUint16(4, 20, true);
    directory.setUint16(6, 20, true);
    directory.setUint16(8, 0x0800, true);
    directory.setUint32(16, checksum, true);
    directory.setUint32(20, blob.size, true);
    directory.setUint32(24, blob.size, true);
    directory.setUint16(28, filename.length, true);
    directory.setUint32(42, offset, true);
    central.push(record, filename);
    offset += header.byteLength + filename.length + blob.size;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new ArrayBuffer(22);
  const footer = new DataView(end);
  footer.setUint32(0, 0x06054b50, true);
  footer.setUint16(8, entries.length, true);
  footer.setUint16(10, entries.length, true);
  footer.setUint32(12, centralSize, true);
  footer.setUint32(16, offset, true);
  signal.throwIfAborted();
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}
