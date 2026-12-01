import assert from 'node:assert/strict';
import test from 'node:test';
import danmaku from '../src/renderer/mixins/playerDanmaku.js';

/** 宿主组件的最小替身：记录弹幕提示条的内容。 */
function createContext(overrides = {}) {
  return {
    notices: [],
    // 真实组件里 mixin 的全部方法都在实例上，替身同样带上
    ...danmaku.methods,
    showDanmakuNotice(message, tone, duration) { this.notices.push({ message, tone, duration }); },
    ...overrides
  };
}

test('danmaku gate requires the setting and either an anime name or local XML', () => {
  const { danmakuEnabled, showDanmakuLayer } = danmaku.computed;
  assert.equal(danmakuEnabled.call({ enableDanmaku: true, danmakuAnimeName: '', danmakuHasLocalXml: false }), false);
  assert.equal(danmakuEnabled.call({ enableDanmaku: false, danmakuAnimeName: 'A', danmakuHasLocalXml: true }), false);
  assert.equal(danmakuEnabled.call({ enableDanmaku: true, danmakuAnimeName: 'A', danmakuHasLocalXml: false }), true);
  assert.equal(danmakuEnabled.call({ enableDanmaku: true, danmakuAnimeName: '', danmakuHasLocalXml: true }), true);
  // 弹幕层只在启用且视频就绪（非加载中、无错误）时挂载
  assert.equal(showDanmakuLayer.call({ enableDanmaku: true, loading: true, error: null }), false);
  assert.equal(showDanmakuLayer.call({ enableDanmaku: true, loading: false, error: new Error('x') }), false);
  assert.equal(showDanmakuLayer.call({ enableDanmaku: true, loading: false, error: null }), true);
});

test('episode number prefers the parsed title and falls back to the episode index', () => {
  const { danmakuEpisodeNumber } = danmaku.computed;
  assert.equal(danmakuEpisodeNumber.call({ currentVideo: { episode: { title: '第 12 集', index: 0 } } }), 12);
  assert.equal(danmakuEpisodeNumber.call({ currentVideo: { episode: { index: 3 } } }), 4);
  assert.equal(danmakuEpisodeNumber.call({ currentVideo: { episode: {} } }), 0);
  assert.equal(danmakuEpisodeNumber.call({ currentVideo: null }), 0);
});

test('providers are enabled unless explicitly turned off', () => {
  const { enabledDanmakuProviderIds } = danmaku.computed;
  assert.deepEqual(
    enabledDanmakuProviderIds.call({ danmakuProviders: { bilibili: false, custom: true } }),
    ['acfun', 'tencent', 'iqiyi', 'youku', 'dandanplay', 'custom']
  );
  assert.deepEqual(
    enabledDanmakuProviderIds.call({}),
    ['bilibili', 'acfun', 'tencent', 'iqiyi', 'youku', 'dandanplay', 'custom']
  );
});

test('search context carries the anime metadata, episode number and enabled providers', () => {
  const { danmakuAnimeMetadata } = danmaku.computed;
  assert.deepEqual(
    danmakuAnimeMetadata.call({ currentVideo: { anime: { name: 'A' } }, duration: 1436.5 }),
    { name: 'A', duration: 1436.5 }
  );
  assert.deepEqual(danmakuAnimeMetadata.call({ currentVideo: null, duration: 0 }), { duration: 0 });

  const context = danmaku.methods.buildDanmakuSearchContext.call({
    danmakuAnimeMetadata: { name: '葬送的芙莉莲', id: 400602 },
    danmakuEpisodeNumber: 5,
    enabledDanmakuProviderIds: ['bilibili', 'dandanplay']
  });
  assert.equal(context.animeName, '葬送的芙莉莲');
  assert.equal(context.bgmId, 400602);
  assert.equal(context.episodeNumber, 5);
  assert.deepEqual(context.providerIds, ['bilibili', 'dandanplay']);
});

test('loaded danmaku switch the runtime state and summarize sources in the notice', () => {
  const context = createContext({ danmakuEpisodeNumber: 5 });
  danmaku.methods.onDanmakuLoaded.call(context, {
    count: 120,
    match: { episodeNumber: 5 },
    sources: [{ status: 'ok', name: 'B 站' }, { status: 'failed', name: 'AcFun' }]
  });
  assert.equal(context.danmakuRuntimeState, 'active');
  assert.deepEqual(context.danmakuSourceStatuses.map(source => source.name), ['B 站', 'AcFun']);
  assert.deepEqual(context.notices, [
    { message: '第 5 集 · 已加载 120 条弹幕 · B 站', tone: 'success', duration: 4200 }
  ]);
});

test('an empty result and a failure surface as warning and error states', () => {
  const empty = createContext({ danmakuEpisodeNumber: 5 });
  danmaku.methods.onDanmakuLoaded.call(empty, { count: 0, sources: 'not-a-list' });
  assert.equal(empty.danmakuRuntimeState, 'empty');
  assert.deepEqual(empty.danmakuSourceStatuses, []);
  assert.equal(empty.notices[0].message, '没有匹配到第 5 集的弹幕');
  assert.equal(empty.notices[0].tone, 'warning');

  const unnamed = createContext({ danmakuEpisodeNumber: 0 });
  danmaku.methods.onDanmakuLoaded.call(unnamed, { count: 0 });
  assert.equal(unnamed.notices[0].message, '当前视频暂无可用弹幕');

  const failed = createContext();
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    danmaku.methods.onDanmakuError.call(failed, '');
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(failed.danmakuRuntimeState, 'error');
  assert.equal(failed.notices[0].message, '弹幕加载失败');
  assert.equal(failed.notices[0].tone, 'error');
});

test('progress status only reacts to the loading phase', () => {
  const context = createContext();
  danmaku.methods.onDanmakuStatus.call(context, { state: 'loading', message: '正在匹配第 3 集…' });
  assert.equal(context.danmakuRuntimeState, 'loading');
  assert.deepEqual(context.notices, [{ message: '正在匹配第 3 集…', tone: 'loading', duration: 0 }]);
  danmaku.methods.onDanmakuStatus.call(context, { state: 'done' });
  assert.equal(context.notices.length, 1);
});

test('a persistent notice has no timer and a timed notice is cleared on unmount', () => {
  // 与 data() 的初始值一致
  const context = { danmakuNotice: '', danmakuNoticeTone: 'info', danmakuNoticeTimer: null, ...danmaku.methods };
  danmaku.methods.showDanmakuNotice.call(context, '正在匹配弹幕…', 'loading', 0);
  assert.equal(context.danmakuNotice, '正在匹配弹幕…');
  assert.equal(context.danmakuNoticeTone, 'loading');
  assert.equal(context.danmakuNoticeTimer, null);
  danmaku.methods.showDanmakuNotice.call(context, '已加载', 'success', 60000);
  assert.ok(context.danmakuNoticeTimer, 'a timed notice should schedule a timer');
  danmaku.beforeUnmount.call(context);
  assert.equal(context.danmakuNoticeTimer, null);
});

test('toggling danmaku persists the preference and previews the loading state', async () => {
  const dispatched = [];
  const context = createContext({
    enableDanmaku: false,
    danmakuEpisodeNumber: 3,
    $store: { dispatch(type, payload) { dispatched.push([type, payload]); } }
  });
  await danmaku.methods.toggleDanmaku.call(context);
  assert.deepEqual(dispatched, [['settings/updateEnableDanmaku', true]]);
  assert.equal(context.danmakuRuntimeState, 'loading');
  assert.equal(context.notices[0].message, '正在匹配第 3 集弹幕…');
  context.enableDanmaku = true;
  await danmaku.methods.toggleDanmaku.call(context);
  assert.deepEqual(dispatched[1], ['settings/updateEnableDanmaku', false]);
  assert.equal(context.danmakuRuntimeState, 'idle');
  assert.equal(context.notices[1].message, '弹幕已关闭');
});

test('the match section loads candidates when opened and a chosen candidate reloads through the layer', async () => {
  let loads = 0;
  const context = createContext({ danmakuMatchVisible: false, async loadDanmakuMatchCandidates() { loads += 1; } });
  await danmaku.methods.toggleDanmakuMatchSection.call(context);
  assert.equal(context.danmakuMatchVisible, true);
  assert.equal(loads, 1);
  await danmaku.methods.toggleDanmakuMatchSection.call(context);
  assert.equal(context.danmakuMatchVisible, false);
  assert.equal(loads, 1);

  const calls = [];
  const candidate = { title: '某番 第 5 话' };
  const target = createContext({
    danmakuSettingsVisible: true,
    danmakuMatchVisible: true,
    $refs: { danmakuLayer: { async loadWithOverride(providerId, chosen) { calls.push([providerId, chosen]); } } }
  });
  await danmaku.methods.applyDanmakuMatch.call(target, 'bilibili', candidate);
  assert.deepEqual(calls, [['bilibili', candidate]]);
  assert.equal(target.danmakuSettingsVisible, false);
  assert.equal(target.danmakuMatchVisible, false);
  assert.equal(target.danmakuRuntimeState, 'loading');
  assert.equal(target.notices[0].message, '正在使用 某番 第 5 话 重新加载…');
});

test('candidate search stores groups and reports failures without leaving the loading flag on', async () => {
  const context = createContext({ danmakuMatchLoading: false, danmakuMatchGroups: ['stale'], buildDanmakuSearchContext: () => ({}) });
  const groups = [{ providerId: 'bilibili', candidates: [] }];
  globalThis.window = { electronAPI: { danmakuSearchProviders: async () => groups } };
  try {
    await danmaku.methods.loadDanmakuMatchCandidates.call(context);
    assert.deepEqual(context.danmakuMatchGroups, groups);
    assert.equal(context.danmakuMatchLoading, false);
    globalThis.window.electronAPI.danmakuSearchProviders = async () => { throw new Error('网络不可达'); };
    await danmaku.methods.loadDanmakuMatchCandidates.call(context);
  } finally {
    delete globalThis.window;
  }
  assert.deepEqual(context.danmakuMatchGroups, []);
  assert.equal(context.danmakuMatchLoading, false);
  assert.deepEqual(context.notices, [{ message: '网络不可达', tone: 'error', duration: 5000 }]);
});

test('importing local XML turns on danmaku first when disabled and surfaces unavailable layer', async () => {
  const dispatched = [];
  const imported = [];
  const context = createContext({
    enableDanmaku: false,
    $store: {
      async dispatch(type, payload) {
        dispatched.push([type, payload]);
        if (type === 'settings/updateEnableDanmaku') context.enableDanmaku = payload;
      }
    },
    $refs: {},
    async $nextTick() {
      context.$refs.danmakuLayer = { async importLocalXml(filePath) { imported.push(filePath); } };
    }
  });
  globalThis.window = {
    electronAPI: {
      selectFile: async () => ({ canceled: false, filePaths: ['D:\\danmaku.xml'] })
    }
  };
  try {
    await danmaku.methods.onDanmakuImportXml.call(context);
  } finally {
    delete globalThis.window;
  }
  assert.deepEqual(dispatched, [['settings/updateEnableDanmaku', true]]);
  assert.deepEqual(imported, ['D:\\danmaku.xml']);

  const notReady = createContext({ enableDanmaku: true, $refs: {} });
  globalThis.window = {
    electronAPI: {
      selectFile: async () => ({ canceled: false, filePaths: ['D:\\danmaku.xml'] })
    }
  };
  try {
    await danmaku.methods.onDanmakuImportXml.call(notReady);
  } finally {
    delete globalThis.window;
  }
  assert.equal(notReady.notices[0].message, '视频尚未就绪，暂无法导入弹幕');
  assert.equal(notReady.notices[0].tone, 'warning');
});
