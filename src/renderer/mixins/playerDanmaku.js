/**
 * 播放器弹幕 mixin（开关 / 匹配 / 运行状态 / 提示条）
 *
 * 从 VideoPlayer.vue 抽出的「弹幕」职责（体积棘轮要求新代码先拆职责），与 playerSubtitle.js 对称：
 *  - 弹幕运行状态与提示条（danmakuRuntimeState / danmakuNotice*）
 *  - 弹幕匹配面板状态（danmakuMatchVisible / Loading / Groups）
 *  - 开关、重新匹配、手动匹配候选、导入本地 XML 等方法
 *  - 弹幕相关的 settings getter / action 映射
 *
 * 依赖宿主组件提供：
 *  - data：loading / error（决定是否挂载弹幕层）
 *  - mapGetters：duration（随番剧元数据传给弹幕层）
 *  - 模板里的 $refs.danmakuLayer（DanmakuLayer 组件实例）
 */
import { mapGetters, mapActions } from 'vuex';
import { extractEpisodeNumber } from '../utils/episodeList.js';
import { buildDanmakuContext } from '../utils/danmakuSearchContext.js';

export default {
    data() {
        return {
            danmakuNotice: '',
            danmakuNoticeTone: 'info',
            danmakuNoticeTimer: null,
            danmakuRuntimeState: 'idle',
            danmakuSourceStatuses: [],
            danmakuMatchVisible: false,
            danmakuSettingsVisible: false,
            danmakuMatchLoading: false,
            danmakuMatchGroups: [],
            danmakuHasLocalXml: false
        };
    },
    computed: {
        ...mapGetters('settings', [
            'enableDanmaku', 'danmakuFontSize', 'danmakuOpacity', 'danmakuSpeed',
            'danmakuDisplayArea', 'danmakuDensity', 'danmakuProviders'
        ]),
        // 弹幕开关：受设置和当前视频是否有番剧名（或已导入本地 XML）双重控制
        danmakuEnabled() {
            return this.enableDanmaku && (!!this.danmakuAnimeName || this.danmakuHasLocalXml);
        },
        danmakuActive() {
            return this.danmakuEnabled && this.danmakuRuntimeState === 'active';
        },
        danmakuPending() {
            return this.danmakuEnabled && ['idle', 'loading'].includes(this.danmakuRuntimeState);
        },
        // 是否渲染弹幕层组件（仅当启用弹幕时才挂载，节省资源）
        showDanmakuLayer() {
            return this.enableDanmaku && !this.loading && !this.error;
        },
        // 当前播放番剧名（用于 dandanplay 搜索）
        danmakuAnimeName() {
            return this.currentVideo?.anime?.name || '';
        },
        danmakuEpisodeNumber() {
            const episode = this.currentVideo?.episode;
            const parsed = extractEpisodeNumber(episode);
            if (parsed > 0) return parsed;
            const index = Number(episode?.index);
            return Number.isInteger(index) && index >= 0 ? index + 1 : 0;
        },
        // display-area-ratio prop 对应 store 的 danmakuDisplayArea
        danmakuDisplayAreaRatio() { return this.danmakuDisplayArea; },
        danmakuAnimeMetadata() {
            return { ...(this.currentVideo?.anime || {}), duration: Number(this.duration) || 0 };
        },
        enabledDanmakuProviderIds() {
            const configured = this.danmakuProviders || {};
            return ['bilibili', 'acfun', 'tencent', 'iqiyi', 'youku', 'dandanplay', 'custom'].filter(id => configured[id] !== false);
        }
    },
    watch: {
        currentVideo() {
            this.danmakuHasLocalXml = false;
        },
        showDanmakuLayer(visible) {
            if (visible && this.currentVideo?.anime?.isLocal && !this.danmakuHasLocalXml && this.danmakuRuntimeState === 'loading') {
                this.danmakuRuntimeState = 'idle';
            }
        }
    },
    methods: {
        ...mapActions('settings', ['updateDanmakuFontSize']),

        async toggleDanmaku() {
            const nextEnabled = !this.enableDanmaku;
            await this.$store.dispatch('settings/updateEnableDanmaku', nextEnabled);
            if (nextEnabled) {
                if (this.currentVideo?.anime?.isLocal && !this.danmakuHasLocalXml) {
                    this.danmakuRuntimeState = 'idle';
                    this.showDanmakuNotice('弹幕已开启，可导入本地 XML 或手动匹配', 'info');
                } else {
                    this.danmakuRuntimeState = 'loading';
                    this.showDanmakuNotice(
                        this.danmakuEpisodeNumber > 0
                            ? `正在匹配第 ${this.danmakuEpisodeNumber} 集弹幕…`
                            : '正在匹配弹幕…',
                        'loading',
                        0
                    );
                }
            } else {
                this.danmakuRuntimeState = 'idle';
                this.showDanmakuNotice('弹幕已关闭', 'info');
            }
        },

        /**
         * 导入本地 XML 弹幕文件（由 ControlBar 按钮触发）
         */
        async onDanmakuImportXml() {
            try {
                const result = await window.electronAPI.selectFile([
                    { name: 'XML 弹幕', extensions: ['xml'] }
                ]);
                if (!result || result.canceled || !result.filePaths || result.filePaths.length === 0) {
                    return;
                }
                const filePath = result.filePaths[0];
                if (!this.enableDanmaku) {
                    await this.$store.dispatch('settings/updateEnableDanmaku', true);
                    await this.$nextTick?.();
                }
                if (this.$refs?.danmakuLayer) {
                    await this.$refs.danmakuLayer.importLocalXml(filePath);
                } else {
                    this.showDanmakuNotice('视频尚未就绪，暂无法导入弹幕', 'warning', 4000);
                }
            } catch (e) {
                console.error('[VideoPlayer] 导入弹幕失败:', e);
                this.showDanmakuNotice(e?.message || '导入本地弹幕失败', 'error', 5000);
            }
        },

        buildDanmakuSearchContext() {
            return buildDanmakuContext({
                anime: this.danmakuAnimeMetadata || {},
                episodeNumber: this.danmakuEpisodeNumber,
                providerIds: this.enabledDanmakuProviderIds
            });
        },

        async refreshDanmaku() {
            if (!this.$refs.danmakuLayer) return;
            this.danmakuHasLocalXml = false;
            this.danmakuRuntimeState = 'loading';
            this.showDanmakuNotice('正在重新匹配全部弹幕源…', 'loading', 0);
            await this.$refs.danmakuLayer.loadDanmaku(true);
        },

        // 面板内校正按钮：展开加载候选，再点收起
        async toggleDanmakuMatchSection() {
            if (this.danmakuMatchVisible) {
                this.danmakuMatchVisible = false;
                return;
            }
            this.danmakuMatchVisible = true;
            await this.loadDanmakuMatchCandidates();
        },

        async loadDanmakuMatchCandidates() {
            this.danmakuMatchLoading = true;
            this.danmakuMatchGroups = [];
            try {
                this.danmakuMatchGroups = await window.electronAPI?.danmakuSearchProviders?.(
                    this.buildDanmakuSearchContext()
                ) || [];
            } catch (error) {
                this.showDanmakuNotice(error.message || '弹幕候选搜索失败', 'error', 5000);
            } finally {
                this.danmakuMatchLoading = false;
            }
        },

        async applyDanmakuMatch(providerId, candidate) {
            this.danmakuSettingsVisible = false;
            this.danmakuMatchVisible = false;
            this.danmakuRuntimeState = 'loading';
            this.showDanmakuNotice(`正在使用 ${candidate.title} 重新加载…`, 'loading', 0);
            await this.$refs.danmakuLayer?.loadWithOverride?.(providerId, candidate);
        },

        onDanmakuLoaded(info) {
            const count = Number(info?.count) || 0;
            if (info?.source === 'local') {
                this.danmakuHasLocalXml = count > 0;
            }
            this.danmakuSourceStatuses = Array.isArray(info?.sources) ? info.sources : [];
            this.danmakuRuntimeState = count > 0 ? 'active' : 'empty';
            if (count > 0) {
                const episodeLabel = info?.match?.episodeNumber
                    ? `第 ${info.match.episodeNumber} 集 · `
                    : '';
                const sourceNames = this.danmakuSourceStatuses
                    .filter(source => source.status === 'ok')
                    .map(source => source.name)
                    .filter(Boolean);
                const sourceLabel = sourceNames.length ? ` · ${sourceNames.join(' + ')}` : '';
                this.showDanmakuNotice(`${episodeLabel}已加载 ${count} 条弹幕${sourceLabel}`, 'success', 4200);
                return;
            }
            this.showDanmakuNotice(
                this.danmakuEpisodeNumber > 0
                    ? `没有匹配到第 ${this.danmakuEpisodeNumber} 集的弹幕`
                    : '当前视频暂无可用弹幕',
                'warning',
                5000
            );
        },

        onDanmakuError(msg) {
            this.danmakuRuntimeState = 'error';
            console.warn('[VideoPlayer] 弹幕加载失败:', msg);
            this.showDanmakuNotice(msg || '弹幕加载失败', 'error', 6500);
        },

        onDanmakuStatus(status) {
            if (status?.state === 'loading') {
                this.danmakuRuntimeState = 'loading';
                this.showDanmakuNotice(status.message || '正在匹配弹幕…', 'loading', 0);
            }
        },

        showDanmakuNotice(message, tone = 'info', duration = 2800) {
            if (this.danmakuNoticeTimer) {
                clearTimeout(this.danmakuNoticeTimer);
                this.danmakuNoticeTimer = null;
            }
            this.danmakuNotice = String(message || '');
            this.danmakuNoticeTone = tone;
            if (this.danmakuNotice && duration > 0) {
                this.danmakuNoticeTimer = setTimeout(() => {
                    this.danmakuNotice = '';
                    this.danmakuNoticeTimer = null;
                }, duration);
            }
        }
    },
    beforeUnmount() {
        if (this.danmakuNoticeTimer) {
            clearTimeout(this.danmakuNoticeTimer);
            this.danmakuNoticeTimer = null;
        }
    }
};
