import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { registerLocalVideoIpc } = require('../src/main/ipc/localVideo');

function createHarness(overrides = {}) {
  const handlers = new Map();
  const openedWindows = [];
  const localVideo = registerLocalVideoIpc({
    handle(channel, listener) { handlers.set(channel, listener); },
    dialog: overrides.dialog || { async showOpenDialog() { return { canceled: true, filePaths: [] }; } },
    BrowserWindow: overrides.BrowserWindow || {
      getFocusedWindow: () => null,
      getAllWindows: () => []
    },
    getMainWindow: overrides.getMainWindow || (() => null),
    mediaLibraryService: overrides.mediaLibraryService || {
      createMediaUrl(libraryId, filePath) {
        return `sakurafall-media://asset/${libraryId}-${path.basename(filePath)}`;
      }
    },
    createPlayerWindow(payload) {
      openedWindows.push(payload);
    }
  });
  return { handlers, openedWindows, localVideo };
}

test('openLocalVideo rejects missing files, directories, and unsupported extensions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakurafall-local-video-'));
  try {
    const fakeVideoDir = path.join(tmpDir, 'folder.mp4');
    const txtFile = path.join(tmpDir, 'notes.txt');
    fs.mkdirSync(fakeVideoDir);
    fs.writeFileSync(txtFile, 'hello');

    const { handlers, openedWindows } = createHarness();
    const invoke = handlers.get('open-local-video');
    assert.ok(invoke, 'open-local-video IPC handler should be registered');

    assert.deepEqual(await invoke({}, path.join(tmpDir, 'missing.mp4')), {
      success: false,
      error: '不是可播放的视频文件'
    });
    assert.deepEqual(await invoke({}, fakeVideoDir), {
      success: false,
      error: '不是可播放的视频文件'
    });
    assert.deepEqual(await invoke({}, txtFile), {
      success: false,
      error: '不是可播放的视频文件'
    });
    assert.equal(openedWindows.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openLocalVideo opens media token URL without leaking the filesystem path to renderer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sakurafall-local-video-'));
  try {
    const videoFile = path.join(tmpDir, 'episode-01.mkv');
    fs.writeFileSync(videoFile, 'stub');

    const { handlers, openedWindows, localVideo } = createHarness();
    const result = await handlers.get('open-local-video')({}, videoFile);
    assert.deepEqual(result, { success: true });
    assert.equal(openedWindows.length, 1);

    const payload = openedWindows[0];
    assert.equal(payload.title, 'episode-01.mkv');
    assert.equal(payload.url, 'sakurafall-media://asset/local-single-episode-01.mkv');
    assert.equal(payload.episode.id, payload.url);
    assert.equal(payload.episodeId, payload.url);
    assert.equal(payload.anime.isLocal, true);
    assert.equal(payload.lineId, 'local-file');
    assert.equal(payload.isLocalDownload, true);
    assert.equal(JSON.stringify(payload).includes(tmpDir), false, 'raw filesystem path must not reach renderer');
    assert.equal(localVideo.menuItem.accelerator, 'CmdOrCtrl+O');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openLocalVideo returns canceled when dialog is dismissed', async () => {
  const { handlers, openedWindows } = createHarness({
    dialog: { async showOpenDialog() { return { canceled: true, filePaths: [] }; } }
  });
  const result = await handlers.get('open-local-video')({}, '');
  assert.deepEqual(result, { success: false, canceled: true });
  assert.equal(openedWindows.length, 0);
});
