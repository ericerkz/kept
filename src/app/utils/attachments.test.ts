import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachmentMimeType, audioAttachmentType, playbackTime, uploadTimeoutMs, viewableAttachmentType, voiceNoteFilename, voiceNoteSeconds } from './attachments.ts';

test('audio files get one type whatever the browser calls them', () => {
  for (const [name, supplied, expected] of [
    ['a.m4a', 'audio/x-m4a', 'audio/mp4'], ['a.M4A', '', 'audio/mp4'], ['a.mp3', 'audio/mp3', 'audio/mpeg'], ['a.wav', 'audio/vnd.wave', 'audio/wav'],
    ['a.ogg', 'video/ogg', 'audio/ogg'], ['a.aac', 'audio/vnd.dlna.adts', 'audio/aac'], ['a.flac', 'audio/x-flac', 'audio/flac'], ['a.m4a', 'application/octet-stream', 'audio/mp4']
  ]) assert.equal(attachmentMimeType(name, supplied), expected, `${name} as ${supplied}`);
  assert.throws(() => attachmentMimeType('a.m4a', 'text/html'));
  assert.throws(() => attachmentMimeType('a.mp4', 'video/mp4'));
});

test('only audio files are played, and never opened as a page', () => {
  assert.equal(audioAttachmentType('talk.MP3'), 'audio/mpeg');
  for (const name of ['report.pdf', 'page.html', 'talk.mp3.html', 'noextension', 'a.constructor', '']) assert.equal(audioAttachmentType(name), '', name);
  assert.equal(viewableAttachmentType('talk.mp3'), '');
});

test('a recording carries its length in its name', () => {
  const name = voiceNoteFilename(new Date(2026, 11, 29, 9, 5, 7), 768_400);
  assert.equal(name, 'Voice note 2026-12-29 09.05.07 (12m48s).m4a');
  assert.equal(voiceNoteSeconds(name), 768);
  assert.equal(voiceNoteSeconds(voiceNoteFilename(new Date(), 3_600_000)), 3600);
  assert.equal(voiceNoteSeconds(voiceNoteFilename(new Date(), 200)), 1, 'never shown as empty');
  for (const other of ['Interview (12m48s).m4a', 'Voice note.m4a', `${name}.html`]) assert.equal(voiceNoteSeconds(other), 0, other);
});

test('playback times', () => {
  assert.deepEqual([0, 9.9, 768, 3600, NaN, Infinity].map(playbackTime), ['0:00', '0:09', '12:48', '1:00:00', '0:00', '0:00']);
});

test('uploads get longer the bigger they are', () => {
  assert.equal(uploadTimeoutMs(0), 12000);
  // An hour of speech at 64 KB a second.
  assert.ok(uploadTimeoutMs(15_000_000) > 15_000_000 / 65_536 * 1000);
});
