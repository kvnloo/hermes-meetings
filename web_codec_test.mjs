import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { publishDefaults, signalUrl } from './web_assets/meeting.mjs';

const sdk = createRequire(import.meta.url)('./web_assets/livekit-client-2.18.5.umd.js');

test('pinned SDK exposes the encoder capability probe used by the client', () => {
  assert.equal(sdk.version, '2.18.5');
  assert.equal(typeof sdk.supportsAV1, 'function');
});

test('an AV1-capable sender is configured for L3T3 with VP8 backup', () => {
  const room = new sdk.Room({ publishDefaults: publishDefaults(true) });
  assert.equal(room.options.publishDefaults.videoCodec, 'av1');
  assert.equal(room.options.publishDefaults.scalabilityMode, 'L3T3');
  assert.deepEqual(room.options.publishDefaults.backupCodec, { codec: 'vp8' });
  assert.equal(room.options.publishDefaults.red, true);
});

test('a sender without AV1 uses VP8 simulcast and Opus RED', () => {
  const room = new sdk.Room({ publishDefaults: publishDefaults(false) });
  assert.equal(room.options.publishDefaults.videoCodec, 'vp8');
  assert.equal(room.options.publishDefaults.simulcast, true);
  assert.equal(room.options.publishDefaults.red, true);
});

const at = (href) => new URL(href);

test('the documented loopback HTTP origin signals over ws:// to the same host', () => {
  assert.equal(signalUrl(at('http://127.0.0.1:9555/'), true), 'ws://127.0.0.1:9555');
  assert.equal(signalUrl(at('http://localhost:9555/'), true), 'ws://localhost:9555');
});

test('the private HTTPS origin signals over wss:// to the same host', () => {
  assert.equal(signalUrl(at('https://box.tail1.ts.net:9443/'), true), 'wss://box.tail1.ts.net:9443');
});

test('no join over plain HTTP off loopback or outside a secure context', () => {
  assert.equal(signalUrl(at('http://box.tail1.ts.net:9443/'), true), null);
  assert.equal(signalUrl(at('http://100.64.0.11:9443/'), true), null);
  assert.equal(signalUrl(at('http://127.0.0.1:9555/'), false), null);
  assert.equal(signalUrl(at('https://box.tail1.ts.net:9443/'), false), null);
});
