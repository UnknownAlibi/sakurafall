/**
 * 全局 UI 组件单测：确认弹窗服务 + 通知堆叠上限/去重 + 全局挂载守卫
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

import confirmState, { openConfirm, settleConfirm } from '../src/renderer/services/confirmService.js';
import notificationModule from '../src/renderer/store/modules/notification.js';
import favoriteModule from '../src/renderer/store/modules/favorite.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('confirmService: 确认/取消正确 resolve，重复打开时旧的自动取消', async () => {
  // 上一次会话若残留，先清掉
  if (confirmState.visible) settleConfirm(false);

  // 确认路径
  const p1 = openConfirm({ title: '删除', message: '确认删除？', danger: true });
  assert.equal(confirmState.visible, true);
  assert.equal(confirmState.title, '删除');
  assert.equal(confirmState.danger, true);
  settleConfirm(true);
  assert.equal(await p1, true);
  assert.equal(confirmState.visible, false);

  // 取消路径（ESC / 遮罩点击同样走 settleConfirm(false)）
  const p2 = openConfirm({ title: '取消测试' });
  settleConfirm(false);
  assert.equal(await p2, false);

  // 未关闭时再次打开：旧 Promise 必须以 false 收场，不能悬挂
  const p3 = openConfirm({ title: '第一个' });
  const p4 = openConfirm({ title: '第二个' });
  assert.equal(confirmState.title, '第二个');
  assert.equal(await p3, false);
  settleConfirm(true);
  assert.equal(await p4, true);
});

test('effect presets keep the document root visible', () => {
  const mainCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/main.css'), 'utf8');

  assert.match(mainCss, /html\[data-ui-effects\]\s*\{[\s\S]*?display:\s*block\s*!important;/);
});

test('detail episode picker renders only reliable sources with playable episodes', () => {
  const detail = fs.readFileSync(path.join(root, 'src/renderer/components/AnimeZone/AnimeDetail.vue'), 'utf8');
  assert.match(detail, /v-for="source in displayPlaySources"/);
  assert.match(detail, /displayPlaySources\(\)\s*\{[\s\S]*?source\.status === 'success'[\s\S]*?source\.matchReliable[\s\S]*?source\.playableEpisodeCount > 0/);
  assert.doesNotMatch(detail, /if \(this\.reliableSourceCount === 0\) return this\.playSources/);
  assert.doesNotMatch(detail, /source-hidden-summary/);
  assert.match(detail, /displayEpisodeLineName\(line\.lineId, lineIndex\)/);
  assert.match(detail, /displayEpisodeLineName\(lineId, index\)/);
  assert.doesNotMatch(detail, />\s*线路 \{\{ lineIndex \+ 1 \}\}/);
  assert.doesNotMatch(detail, />\s*线路 \{\{ index \+ 1 \}\}/);
  assert.doesNotMatch(detail, /returnOnFirstSuccess:\s*true/);
  assert.doesNotMatch(detail, /continuePlaySourceSearch\(/);
  assert.match(detail, /sourceProviderSnapshotGet/);
  assert.match(detail, /sourceProviderSnapshotSet/);
  assert.match(detail, /const completeStatuses = mergeSourceSearchStatuses\(freshStatuses, staleSnapshot\?\.sources \|\| \[\]\)/);
  assert.match(detail, /this\.loadingSources\s*=\s*false;[\s\S]*?this\.expandFirstPlayableSource\(\)/);
});

test('discovery collapse controls and continue-watching delete use isolated native buttons', () => {
  const componentsDir = path.join(root, 'src/renderer/components/AnimeZone');
  const continueWatching = fs.readFileSync(path.join(componentsDir, 'ContinueWatching.vue'), 'utf8');
  const hotAnime = fs.readFileSync(path.join(componentsDir, 'HotAnimeList.vue'), 'utf8');
  const schedule = fs.readFileSync(path.join(componentsDir, 'BangumiSchedule.vue'), 'utf8');
  const mainCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/main.css'), 'utf8');
  const kawaiiCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/kawaii.css'), 'utf8');

  for (const source of [continueWatching, hotAnime, schedule]) {
    assert.match(source, /<button[\s\S]*?class="(?:continue-header|section-header)"[\s\S]*?@click="toggleCollapsed"/);
    assert.match(source, /class="(?:continue-header|section-header)"\s+data-stable-hitbox/);
    assert.match(source, /class="collapse-toggle">/);
    assert.doesNotMatch(source, /class="collapse-toggle"[^>]*@click/);
    assert.match(source, /\.collapse-toggle\s*\{[\s\S]*?pointer-events:\s*none;[\s\S]*?min-width:\s*64px;[\s\S]*?min-height:\s*34px;/);
    assert.match(source, /class="collapsible-shell" :class="\{ collapsed \}"/);
    assert.match(source, /grid-template-rows:\s*0fr/);
  }

  for (const style of [mainCss, kawaiiCss]) {
    assert.match(style, /button:not\(:disabled\):not\(\[data-stable-hitbox\]\)/);
  }
  assert.match(mainCss, /button\[data-stable-hitbox\]:active\s*\{[\s\S]*?transform:\s*none;/);

  assert.match(continueWatching, /class="continue-resume-btn"[\s\S]*?@click="\$emit\('resume', item\)"/);
  assert.match(continueWatching, /class="continue-delete-btn"[\s\S]*?@pointerdown\.stop[\s\S]*?@click\.stop\.prevent="\$emit\('remove', item\)"/);
  assert.doesNotMatch(continueWatching, /class="continue-card"[^>]*@click=/);
});

test('continue-watching removal updates immediately and rolls back on IPC failure', async () => {
  const history = [
    { anime_id: '1', source: 'ffzy', name: 'A' },
    { anime_id: '2', source: 'legacy', name: 'B' }
  ];
  const state = { recentHistory: history.slice() };
  const commit = (type, payload) => favoriteModule.mutations[type](state, payload);
  const originalWindow = globalThis.window;

  try {
    globalThis.window = { electronAPI: { historyRemove: async () => ({ changes: 1 }) } };
    assert.equal(await favoriteModule.actions.removePlayHistory(
      { commit, state },
      { animeId: '1', source: 'ffzy' }
    ), true);
    assert.deepEqual(state.recentHistory.map(item => item.anime_id), ['2']);

    state.recentHistory = history.slice();
    globalThis.window.electronAPI.historyRemove = async () => ({ error: 'database unavailable' });
    assert.equal(await favoriteModule.actions.removePlayHistory(
      { commit, state },
      { animeId: '1', source: 'ffzy' }
    ), false);
    assert.deepEqual(state.recentHistory, history);
  } finally {
    globalThis.window = originalWindow;
  }
});

test('application updater is fully global: mounted in window chrome, absent from settings', () => {
  const settings = fs.readFileSync(path.join(root, 'src/renderer/views/Settings.vue'), 'utf8');
  const windowChrome = fs.readFileSync(path.join(root, 'src/renderer/components/Common/WindowChrome.vue'), 'utf8');
  const updater = fs.readFileSync(path.join(root, 'src/renderer/components/Common/UpdateCenter.vue'), 'utf8');
  const card = fs.readFileSync(path.join(root, 'src/renderer/components/Common/UpdateCard.vue'), 'utf8');

  // 全局入口：无边框窗口的悬浮控件条常驻徽标 + 下拉卡片，不再依赖设置页
  assert.match(windowChrome, /<UpdateCenter\s*\/>/);
  assert.doesNotMatch(settings, /<UpdateSettings\s*\/>/);
  assert.doesNotMatch(settings, /async checkForUpdates\s*\(/);
  // 设置页不再承载任何更新 UI（含更新源输入框）
  assert.doesNotMatch(settings, /update-source-url/);

  // 卡片异步加载：常驻徽标不得把卡片体积带进主 chunk（体积预算会顶破）
  assert.match(updater, /defineAsyncComponent\(\s*\(\)\s*=>\s*import\('\.\/UpdateCard\.vue'\)\s*\)/);
  assert.match(updater, /mapGetters\(\s*'update'/);

  // 更新源配置内嵌在卡片里，更新功能自成一体
  assert.match(card, /updateSetUrl/);
  assert.match(card, /update-source-input/);
  // 状态与监听来自全局 store，而不是组件局部 data
  assert.match(card, /mapState\(\s*'update'/);
  // 不再有跳转设置页的入口
  assert.doesNotMatch(updater + card, /goSettings/);
  assert.match(updater, /@keyframes update-spin/);
});

test('IPC 边界：响应式对象必须先转成可克隆值', () => {
  const preload = fs.readFileSync(path.join(root, 'src/main/preload.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/renderer/App.vue'), 'utf8');

  // 回归：渲染层会直接把 store.state / localSettings 里的响应式 Proxy 传进来，
  // 未包装时 structuredClone 抛 "An object could not be cloned."，调用方后续逻辑整段中断
  assert.match(
    preload,
    /danmakuConfigureProviders:\s*\(config\)\s*=>\s*ipcRenderer\.invoke\('danmaku-configure-providers',\s*toIpcSafeValue\(config\)\)/,
    'danmakuConfigureProviders 必须经 toIpcSafeValue 包装'
  );

  // 启动流程的连带伤害回归：弹幕同步失败不得跳过随后的提醒/下载监听绑定
  const syncStart = app.indexOf('danmakuConfigureProviders');
  const bindingStart = app.indexOf('download/bindProgressListener');
  assert.ok(syncStart > 0 && bindingStart > syncStart, '启动流程顺序：弹幕同步在提醒/下载绑定之前');
  assert.match(
    app.slice(syncStart, bindingStart),
    /catch\s*\(/,
    '弹幕同步必须就地捕获异常，否则会连带跳过下载进度与更新提醒的监听绑定'
  );
});

test('Bangumi stale refresh warms cache without replacing the visible filter result', () => {
  const animeZone = fs.readFileSync(path.join(root, 'src/renderer/views/AnimeZone.vue'), 'utf8');
  const start = animeZone.indexOf('scheduleBangumiStaleRefresh');
  const end = animeZone.indexOf('scheduleBangumiListMetaEnrichment', start);
  const refreshBlock = animeZone.slice(start, end);

  assert.match(refreshBlock, /refresh:\s*true/);
  assert.match(refreshBlock, /commitResult:\s*false/);
  assert.doesNotMatch(refreshBlock, /SET_ANIME_LIST/);
  assert.doesNotMatch(refreshBlock, /this\.totalItems\s*=/);
});

test('notification: 同屏最多 5 条，超出移除最旧的', () => {
  const state = { notifications: [] };
  const add = notificationModule.mutations.ADD_NOTIFICATION;
  for (let i = 0; i < 8; i++) {
    add(state, { id: `n${i}`, title: `t${i}`, type: 'info' });
  }
  assert.equal(state.notifications.length, 5);
  // 保留的是最新的 5 条（n3..n7）
  assert.deepEqual(state.notifications.map(n => n.id), ['n3', 'n4', 'n5', 'n6', 'n7']);
});

test('notification: 短时间内完全相同的通知去重，不同内容不去重', () => {
  const state = { notifications: [] };
  const context = {
    state,
    commit(type, payload) {
      notificationModule.mutations[type](state, payload);
    }
  };
  const show = notificationModule.actions.showNotification;

  const first = show(context, { type: 'error', title: '网络错误', message: '请求超时' });
  assert.ok(first, '第一条应正常入列');
  const dup = show(context, { type: 'error', title: '网络错误', message: '请求超时' });
  assert.equal(dup, null, '重复通知应被去重');
  assert.equal(state.notifications.length, 1);

  const other = show(context, { type: 'error', title: '网络错误', message: '另一个接口超时' });
  assert.ok(other, '不同内容不去重');
  assert.equal(state.notifications.length, 2);
});

test('notification: duration <= 0 仍入列（常驻通知）', () => {
  const state = { notifications: [] };
  const context = {
    state,
    commit(type, payload) {
      notificationModule.mutations[type](state, payload);
    }
  };
  const id = notificationModule.actions.showNotification(context, {
    type: 'warning', title: '常驻', message: '不会自动关闭', duration: 0
  });
  assert.ok(id, '常驻通知应有 id');
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].duration, 0);
});

test('全局挂载守卫：App.vue 挂载了通知/确认/命令面板/引导组件', () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/App.vue'), 'utf8');
  assert.match(app, /<GlobalNotification \/>/, '全局通知必须在 App 挂载');
  assert.match(app, /<ConfirmDialog \/>/, '确认弹窗必须在 App 挂载');
  assert.match(app, /<CommandPalette v-if="!isPlayerWindow" \/>/, '命令面板仅主窗口挂载');
  assert.match(app, /<WelcomeOverlay v-if="!isPlayerWindow" \/>/, '首启引导仅主窗口挂载');
});

test('可达性守卫：通知容器含 aria-live，原生 confirm 已全部移除', () => {
  const gn = fs.readFileSync(path.join(root, 'src/renderer/components/Common/GlobalNotification.vue'), 'utf8');
  assert.match(gn, /aria-live="polite"/, '通知容器需 aria-live 供屏幕阅读器播报');

  // 全 renderer 不允许再出现原生 confirm（window.confirm 阻塞且不跟随主题）
  const views = ['views/Downloads.vue', 'views/SourceManager.vue'];
  for (const rel of views) {
    const src = fs.readFileSync(path.join(root, 'src/renderer', rel), 'utf8');
    // 注意排除 $confirm（主题化确认服务）：$ 不是单词字符，需显式排除避免误报
    assert.ok(!/window\.confirm|[^.\w$]confirm\(/.test(src), `${rel} 不应再使用原生 confirm`);
  }
});

test('动效档位守卫：标准演出保留完整动效，但只完整演出启用自定义鼠标', () => {
  const settings = fs.readFileSync(path.join(root, 'src/renderer/views/Settings.vue'), 'utf8');
  const mainCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/main.css'), 'utf8');
  const kawaiiCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/kawaii.css'), 'utf8');
  const variablesCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/variables.css'), 'utf8');
  const cursor = fs.readFileSync(path.join(root, 'src/renderer/components/Common/AnimeCursor.vue'), 'utf8');

  assert.match(settings, /value: 'balanced', label: '标准演出'/, '中档名称应明确为标准演出');
  assert.match(settings, /保留完整界面动效，使用系统鼠标与原生手势/, '中档描述应准确说明差异');
  assert.match(mainCss, /:is\(\[data-ui-effects="anime"\], \[data-ui-effects="balanced"\]\) :where\(\s*\.anime-loading-mascot/, '加载逐帧动画应覆盖两种演出档');
  assert.match(kawaiiCss, /:is\(\[data-ui-effects="anime"\], \[data-ui-effects="balanced"\]\) \.tab-navigation::before/, '氛围动画应覆盖两种演出档');
  assert.doesNotMatch(variablesCss, /\[data-ui-effects="balanced"\][^{]*\{[^}]*--sakura-mascot-image/, '标准演出不能强制使用静态看板娘');
  assert.match(cursor, /this\.enabled = effectsMode === 'anime'/, '自定义鼠标必须只在完整演出启用');
});

test('纯净模式守卫：禁用路由过渡但不能用全局选择器隐藏应用内容', () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/App.vue'), 'utf8');
  const mainCss = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/main.css'), 'utf8');

  assert.match(app, /this\.uiEffectsMode !== 'performance'/, '纯净模式应从 Vue 层关闭路由过渡');
  assert.match(app, /page-forward-enter-from[\s\S]*?opacity: 1 !important;[\s\S]*?transform: none !important;/, '切档时应清理残留的透明过渡状态');
  assert.doesNotMatch(mainCss, /\[data-ui-effects="performance"\]\s+\*[,{]/, '纯净模式不能覆盖全部组件的过渡生命周期');
});

test('detail intro expanded state overrides the refined collapsed max-height', () => {
  const refined = fs.readFileSync(path.join(root, 'src/renderer/assets/styles/refined-ui.css'), 'utf8');
  assert.match(refined, /#app \.intro-text\.expanded\s*\{[^}]*max-height:\s*500px;/);
});

test('main window uses a borderless floating chrome instead of a title bar', () => {
  const app = fs.readFileSync(path.join(root, 'src/renderer/App.vue'), 'utf8');
  const chrome = fs.readFileSync(path.join(root, 'src/renderer/components/Common/WindowChrome.vue'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');

  assert.match(main, /titleBarStyle: 'hidden'[\s\S]*?frame: false/);
  assert.doesNotMatch(app, /<TitleBar/);
  assert.match(app, /<WindowChrome v-if="!isPlayerWindow"/);
  assert.match(app, /with-window-chrome/);
  assert.match(chrome, /-webkit-app-region: drag/);
  assert.match(chrome, /window-chrome-controls[\s\S]*?-webkit-app-region: no-drag/);
  assert.match(chrome, /updateTheme\(this\.isDark \? 'light' : 'dark'\)/);
});

test('main window can be rebuilt while player windows stay open', () => {
  const main = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const start = main.indexOf("secureIpcHandle('show-main-route'");
  const handler = main.slice(start, start + 700);

  assert.match(main, /app\.on\('second-instance'[\s\S]*?if \(!mainWindow \|\| mainWindow\.isDestroyed\(\)\) \{\s*createWindow\(\)/);
  assert.match(main, /async function ensureMainWindow\(\)/);
  assert.match(handler, /await ensureMainWindow\(\)/);
});

test('player episodes drawer scrolls internally without shifting the video', () => {
  const playerWindow = fs.readFileSync(path.join(root, 'src/renderer/views/PlayerWindow.vue'), 'utf8');

  // scrollIntoView 会连带滚动带 overflow:hidden 的播放器容器，展开抽屉时视频会向左抽动
  assert.doesNotMatch(playerWindow, /\.scrollIntoView\s*\(/);
  assert.match(playerWindow, /scrollCurrentIntoView\(\)\s*\{[\s\S]*?\$refs\.episodesListEl[\s\S]*?list\.scrollTop\s*=/);
  // overflow: clip 不产生滚动容器，flex 子项必须显式允许收缩，否则内容会把控制栏顶出窗口
  assert.match(playerWindow, /\.player-body\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*clip;/);
  assert.match(playerWindow, /\.player-section\s*\{[\s\S]*?min-height:\s*0;/);
});

test('player pointer focus and fullscreen idle behavior stay independent', () => {
  const player = fs.readFileSync(path.join(root, 'src/renderer/components/Player/VideoPlayer.vue'), 'utf8');
  const controls = fs.readFileSync(path.join(root, 'src/renderer/components/Player/ControlBar.vue'), 'utf8');
  const platform = fs.readFileSync(path.join(root, 'src/renderer/mixins/playerPlatformIntegration.js'), 'utf8');

  assert.match(controls, /@pointerup="releasePointerFocus"/);
  assert.match(controls, /target\.closest\('button, input\[type="range"\]'\)[\s\S]*?interactive\.blur\(\)/);
  assert.match(controls, /hasOpenInteraction\(\)[\s\S]*?this\.isDragging[\s\S]*?this\.showSettingsMenu/);
  assert.match(player, /'controls-idle': !controlsVisible && \(isPlaying \|\| isFullscreen\)/);
  assert.match(player, /this\.controlsHovered && !this\.isFullscreen/);
  assert.match(player, /this\.\$refs\.controlBar\?\.hasOpenInteraction\?\.\(\)/);
  assert.match(player, /mixins: \[playerPlatformIntegration, watchTogetherMixin, playerPlaybackLifecycle, playerPlaybackStats, playerPlaybackSession, windowFullscreenMixin, playerSubtitle, playerDanmaku\]/);
  assert.match(platform, /isFullscreen\(fullscreen\)[\s\S]*?this\.revealControls\(true\)/);
  assert.match(platform, /data-player-cursor-hidden/);
  assert.match(platform, /createPlayerMediaSession[\s\S]*?next-episode/);

  const animeCursor = fs.readFileSync(path.join(root, 'src/renderer/components/Common/AnimeCursor.vue'), 'utf8');
  assert.match(animeCursor, /attributeFilter:[\s\S]*?'data-player-cursor-hidden'/);
  assert.match(animeCursor, /playerCursorHidden[\s\S]*?this\.visible = false/);
});
