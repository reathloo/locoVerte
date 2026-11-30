import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlobReader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { unlockZip, zipBlobs } from '../src/zip.js';
import { officeEntries } from '../src/office-conversion.js';

test('streamed ZIP checksum remains valid across many Blob chunks', async () => {
  const content = 'local-data-'.repeat(200_000);
  const archive = await zipBlobs([{ name: 'payload.txt', blob: new Blob([content]) }], new AbortController().signal);
  const reader = await officeEntries(archive);
  assert.equal(await reader.read('payload.txt'), content);
});

test('password-protected ZIP uses authenticated AES-256 encryption', async () => {
  const password = 'correct horse battery staple';
  const archive = await zipBlobs(
    [{ name: 'private.txt', blob: new Blob(['local secret']) }],
    new AbortController().signal,
    { password },
  );

  const reader = new ZipReader(new BlobReader(archive), { password, useWebWorkers: false });
  const [entry] = await reader.getEntries();
  assert.equal(entry.filename, 'private.txt');
  assert.equal(entry.encrypted, true);
  assert.equal(entry.extraFieldAES.strength, 3);
  assert.equal(await entry.getData(new TextWriter()), 'local secret');
  await reader.close();

  const wrongReader = new ZipReader(new BlobReader(archive), { password: 'definitely wrong', useWebWorkers: false });
  const [wrongEntry] = await wrongReader.getEntries();
  await assert.rejects(() => wrongEntry.getData(new TextWriter()), /password/i);
  await wrongReader.close();
});

test('password-protected ZIP can be unlocked locally', async () => {
  const signal = new AbortController().signal;
  const archive = await zipBlobs([
    { name: 'notes/private.txt', blob: new Blob(['local secret']) },
    { name: 'image.bin', blob: new Blob([Uint8Array.from([1, 2, 3])]) },
  ], signal, { password: 'correct horse battery staple' });

  const entries = await unlockZip(archive, 'correct horse battery staple', signal);
  assert.deepEqual(entries.map(({ name }) => name), ['notes/private.txt', 'image.bin']);
  assert.equal(await entries[0].blob.text(), 'local secret');
  assert.deepEqual(new Uint8Array(await entries[1].blob.arrayBuffer()), Uint8Array.from([1, 2, 3]));
  await assert.rejects(() => unlockZip(archive, 'wrong password', signal), /incorrect/i);
});

test('unlock rejects an archive that is not encrypted', async () => {
  const signal = new AbortController().signal;
  const archive = await zipBlobs([{ name: 'plain.txt', blob: new Blob(['plain']) }], signal);
  await assert.rejects(() => unlockZip(archive, 'unused', signal), /not password-protected/i);
});

test('unlock rejects unsafe archive paths', async () => {
  const signal = new AbortController().signal;
  const archive = await zipBlobs([{ name: '../outside.txt', blob: new Blob(['unsafe']) }], signal, { password: 'password123' });
  await assert.rejects(() => unlockZip(archive, 'password123', signal), /unsafe/i);
});
