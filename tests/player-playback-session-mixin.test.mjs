import assert from 'node:assert/strict';
import test from 'node:test';
import session from '../src/renderer/mixins/playerPlaybackSession.js';

const methods = session.methods;

/** 宿主组件的最小替身：提供会话方法依赖的状态、方法与 video 元素。 */
function createContext(overrides = {}) {
  const timers = [];
  return {
    timers,
    // 真实组件里 mixin 的全部方法都在实例上，替身同样带上
    ...session.methods,
    mediaLoadGeneration: 7,
    playbackIntent: true,
    currentVideo: { anime: { providerId: 'cms:a' }, lineId: 'l1' },
    playbackTotalFrames: 100,
    playbackDroppedFrames: 4,
    playbackWidth: 1920,
    playbackHeight: 1080,
    sourceFrameRate: 23.976,
    $refs: { videoElement: { seeking: false } },
    ensureSakuraRouteSession() {},
    getCurrentSourceId: () => 'a',
    getCurrentQualitySnapshot: () => ({ height: 1080, bitrate: 5000, frameRate: 24 }),
    trackTimer(timer) { timers.push(timer); return timer; },
    ...overrides
  };
}

/**
 * 可控时钟 + 不真正触发的定时器：会话逻辑大量依赖 Date.now 与 15 秒检查点，
 * 测试内同步推进时间并手动触发检查点回调。
 */
function withHarness(start, run) {
  const real = { now: Date.now, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const scheduled = [];
  let now = start;
  Date.now = () => now;
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, cleared: false };
    scheduled.push(timer);
    return timer;
  };
  globalThis.clearTimeout = timer => { if (timer) timer.cleared = true; };
  try {
    return run(ms => { now = ms; }, scheduled);
  } finally {
    Date.now = real.now;
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
  }
}

function withReports(run) {
  const reports = [];
  globalThis.window = {
    electronAPI: {
      sourceProviderReportPlayback(id, payload) { reports.push({ id, payload }); return Promise.resolve(); }
    }
  };
  try {
    return run(reports);
  } finally {
    delete globalThis.window;
  }
}

test('a session is bound to its media generation and starts unplayed', () => {
  withHarness(1000, () => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'https://example.com/a.m3u8');
    assert.equal(context.playbackSession.generation, 7);
    assert.equal(context.playbackSession.url, 'https://example.com/a.m3u8');
    assert.equal(context.playbackSession.providerId, 'cms:a');
    assert.equal(context.playbackSession.lineId, 'l1');
    assert.equal(context.playbackSession.firstFrameAt, 0);
    assert.equal(methods.currentPlaybackSessionPlayedMs.call(context), 0);
  });
});

test('played time accumulates only between the play start and a pause', () => {
  withHarness(1000, tick => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.pausePlaybackSession.call(context);
    assert.equal(context.playbackSession.playedMs, 0, 'pausing before the first frame is a no-op');
    tick(1400);
    methods.markPlaybackSessionPlaying.call(context);
    assert.equal(context.playbackSession.firstFrameAt, 1400);
    tick(1900);
    assert.equal(methods.currentPlaybackSessionPlayedMs.call(context), 500);
    methods.pausePlaybackSession.call(context);
    assert.equal(context.playbackSession.playedMs, 500);
    tick(2600);
    assert.equal(methods.currentPlaybackSessionPlayedMs.call(context), 500, 'paused time must not count as played');
  });
});

test('a stale generation never marks a first frame', () => {
  withHarness(1000, () => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    context.mediaLoadGeneration = 8;
    methods.markPlaybackSessionPlaying.call(context);
    assert.equal(context.playbackSession.firstFrameAt, 0);
    assert.equal(context.timers.length, 0, 'no checkpoint may be scheduled for a stale session');
  });
});

test('a first frame without play intent records startup but not play time', () => {
  withHarness(1000, () => {
    const context = createContext({ playbackIntent: false });
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.markPlaybackSessionPlaying.call(context);
    assert.ok(context.playbackSession.firstFrameAt > 0);
    assert.equal(context.playbackSession.lastPlayStartedAt, 0);
  });
});

test('stalls are counted only after the first frame and outside intentional seeks', () => {
  withHarness(1000, () => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.markPlaybackSessionStall.call(context);
    assert.equal(context.playbackSession.stallCount, 0, 'no first frame yet');
    methods.markPlaybackSessionPlaying.call(context);
    methods.markIntentionalSeek.call(context);
    assert.equal(context.playbackSession.intentionalSeekUntil, Date.now() + 3000);
    methods.markPlaybackSessionStall.call(context);
    assert.equal(context.playbackSession.stallCount, 0, 'inside the intentional seek window');
    context.playbackSession.intentionalSeekUntil = 0;
    context.$refs.videoElement.seeking = true;
    methods.markPlaybackSessionStall.call(context);
    assert.equal(context.playbackSession.stallCount, 0, 'media element is still seeking');
    context.$refs.videoElement.seeking = false;
    methods.markPlaybackSessionStall.call(context);
    assert.equal(context.playbackSession.stallCount, 1);
    assert.ok(context.playbackSession.stallStartedAt);
    methods.markPlaybackSessionStall.call(context);
    assert.equal(context.playbackSession.stallCount, 1, 'a stall already in progress is not counted twice');
  });
});

test('metrics report frame and drop deltas since the first frame', () => {
  withHarness(1000, () => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.markPlaybackSessionPlaying.call(context);
    context.playbackTotalFrames = 220;
    context.playbackDroppedFrames = 10;
    const { metrics, quality } = methods.buildPlaybackSessionMetrics.call(context, context.playbackSession);
    assert.equal(metrics.totalFrames, 120);
    assert.equal(metrics.droppedFrames, 6);
    assert.equal(metrics.width, 1920);
    assert.equal(metrics.height, 1080);
    assert.equal(metrics.bitrate, 5000);
    assert.equal(metrics.frameRate, 23.976);
    assert.equal(metrics.sustained, false);
    assert.equal(quality.height, 1080);
  });
});

test('closing a session reports the final sample exactly once', () => {
  withReports(reports => withHarness(1000, tick => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.reportPlaybackSessionSample.call(context, context.playbackSession, 'closed');
    assert.equal(reports.length, 0, 'nothing is reported before the first frame');

    tick(1500);
    methods.markPlaybackSessionPlaying.call(context);
    tick(2100);
    methods.markPlaybackSessionStall.call(context);
    tick(3000);
    methods.finalizePlaybackSession.call(context, 'ended');

    assert.equal(reports.length, 1);
    const { payload } = reports[0];
    assert.equal(reports[0].id, 'cms:a');
    assert.equal(payload.sample, 'session');
    assert.equal(payload.reason, 'ended');
    assert.equal(payload.success, true);
    assert.equal(payload.lineId, 'l1');
    assert.equal(payload.metrics.startupMs, 500);
    assert.equal(payload.metrics.playedMs, 600);
    assert.equal(payload.metrics.stallCount, 1);
    assert.equal(payload.metrics.stallMs, 900);
    assert.equal(context.timers[0].cleared, true, 'the pending checkpoint timer is cleared on close');
    assert.equal(context.playbackSession, null);

    methods.finalizePlaybackSession.call(context, 'ended');
    assert.equal(reports.length, 1, 'a closed session cannot report twice');
  }));
});

test('sessions without a provider id fall back to the CMS source id', () => {
  withReports(reports => withHarness(1000, () => {
    const context = createContext({ currentVideo: { anime: {} } });
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.markPlaybackSessionPlaying.call(context);
    methods.finalizePlaybackSession.call(context, 'closed');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].id, 'cms:a');
  }));
});

test('the sustained checkpoint reports once after fifteen seconds of playback', () => {
  withReports(reports => withHarness(1000, (tick, scheduled) => {
    const context = createContext();
    methods.beginPlaybackSession.call(context, 7, 'u');
    methods.markPlaybackSessionPlaying.call(context);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 15000);
    methods.markPlaybackSessionPlaying.call(context, false);
    assert.equal(scheduled.length, 1, 'a pending checkpoint must not be scheduled twice');

    tick(7000);
    scheduled[0].callback();
    assert.equal(reports.length, 0, 'fifteen seconds not reached yet');
    assert.equal(scheduled.length, 2, 'the checkpoint is re-armed while the intent to play remains');
    assert.equal(scheduled[1].delay, 9000);

    tick(16000);
    scheduled[1].callback();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].payload.reason, 'sustained-checkpoint');
    assert.equal(reports[0].payload.metrics.sustained, true);
    assert.equal(context.playbackSession.checkpointReported, true);

    methods.finalizePlaybackSession.call(context, 'ended');
    assert.equal(reports.length, 1, 'a reported checkpoint must not be reported again on close');
  }));
});
