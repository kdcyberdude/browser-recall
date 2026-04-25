import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBisectCaptureMode,
  isFullCapture,
  shouldEnableCdpDomains,
  shouldSendAutoAttach,
  shouldAttachToTargets,
  shouldUseEventDrivenAttach,
} from '../daemon/bisect-capture.js';

describe('bisect-capture', () => {
  afterEach(() => {
    delete process.env.RECALL_BISECT_CAPTURE;
  });

  it('defaults to full', () => {
    assert.equal(resolveBisectCaptureMode({ capture: {} }), 'full');
  });

  it('env overrides config', () => {
    process.env.RECALL_BISECT_CAPTURE = 'connect-only';
    assert.equal(
      resolveBisectCaptureMode({ capture: { bisectCapture: 'domains-only' } }),
      'connect-only'
    );
  });

  it('accepts all aliases', () => {
    for (const [alias, expected] of [
      ['off', 'connect-only'],
      ['bare', 'connect-only'],
      ['minimal', 'connect-only'],
      ['cdp-only', 'domains-only'],
      ['domains', 'domains-only'],
      ['ws-only', 'websocket-only'],
      ['no-attach', 'no-auto-attach'],
    ]) {
      process.env.RECALL_BISECT_CAPTURE = alias;
      assert.equal(
        resolveBisectCaptureMode({ capture: {} }),
        expected,
        `alias '${alias}' should resolve to '${expected}'`
      );
    }
  });

  describe('shouldSendAutoAttach', () => {
    it('false for full — production mode never uses setAutoAttach', () => {
      assert.equal(shouldSendAutoAttach('full'), false);
      assert.equal(shouldSendAutoAttach('websocket-only'), false);
      assert.equal(shouldSendAutoAttach('no-auto-attach'), false);
    });
    it('true only for the explicit bisect modes that reproduce the old behaviour', () => {
      assert.equal(shouldSendAutoAttach('connect-only'), true);
      assert.equal(shouldSendAutoAttach('domains-only'), true);
    });
  });

  describe('shouldUseEventDrivenAttach', () => {
    it('true only for full — safe event-driven attachment via targetCreated', () => {
      assert.equal(shouldUseEventDrivenAttach('full'), true);
    });
    it('false for all other modes', () => {
      assert.equal(shouldUseEventDrivenAttach('websocket-only'), false);
      assert.equal(shouldUseEventDrivenAttach('no-auto-attach'), false);
      assert.equal(shouldUseEventDrivenAttach('connect-only'), false);
      assert.equal(shouldUseEventDrivenAttach('domains-only'), false);
    });
  });

  describe('shouldAttachToTargets (startup enumeration)', () => {
    it('true for full / no-auto-attach / connect-only / domains-only', () => {
      assert.equal(shouldAttachToTargets('full'), true);
      assert.equal(shouldAttachToTargets('no-auto-attach'), true);
      assert.equal(shouldAttachToTargets('connect-only'), true);
      assert.equal(shouldAttachToTargets('domains-only'), true);
    });
    it('false for websocket-only', () => {
      assert.equal(shouldAttachToTargets('websocket-only'), false);
    });
  });

  describe('shouldEnableCdpDomains', () => {
    it('true for full / domains-only', () => {
      assert.equal(shouldEnableCdpDomains('full'), true);
      assert.equal(shouldEnableCdpDomains('domains-only'), true);
    });
    it('false for the rest', () => {
      assert.equal(shouldEnableCdpDomains('websocket-only'), false);
      assert.equal(shouldEnableCdpDomains('no-auto-attach'), false);
      assert.equal(shouldEnableCdpDomains('connect-only'), false);
    });
  });

  it('isFullCapture', () => {
    assert.equal(isFullCapture('full'), true);
    assert.equal(isFullCapture('connect-only'), false);
    assert.equal(isFullCapture('websocket-only'), false);
    assert.equal(isFullCapture('no-auto-attach'), false);
  });
});
