#!/usr/bin/env node
/**
 * 一条命令跑完「静态门禁 + 单元/回归测试 + 构建预算 + 打包产物审计」。
 *
 * 设计原则：
 * - 不引入新依赖，全部调用仓库已有脚本，避免出现第二套判定标准。
 * - 默认只跑不依赖外部网络的步骤；需要真实站点/镜像的审计必须显式 --online。
 * - 单步失败不打断后续步骤（默认），结束后统一汇总并以非 0 退出。
 * - 每步独立日志与耗时，报告写入 artifacts/verify-all-report.json。
 * - 审计脚本可能留下 Electron/vite 子进程（父进程被 kill 时子进程不一定退出），
 *   这里按审计专用调试端口与 5173 监听情况做兜底清理。
 *
 * 用法：
 *   node scripts/verify-all.js                 # lint + verify + 本地产物审计
 *   node scripts/verify-all.js --build         # 额外重新打包后再审计
 *   node scripts/verify-all.js --online        # 追加依赖 Bangumi 的目录筛选审计
 *   node scripts/verify-all.js --skip-verify   # 复用已有构建，只跑审计
 *   node scripts/verify-all.js --only=audit-scroll
 *   node scripts/verify-all.js --skip=lint,audit-player-memory
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'artifacts', 'verify-all');
const REPORT_PATH = path.join(ROOT, 'artifacts', 'verify-all-report.json');
const PACKAGED_EXE = path.join(ROOT, 'dist-app', 'win-unpacked', 'SakuraFall.exe');
const RENDERER_BUILD = path.join(ROOT, 'dist', 'renderer', 'index.html');

const AUDIT_PORTS = [9237, 9241, 9243, 9257];
const IS_WINDOWS = process.platform === 'win32';

const argv = process.argv.slice(2);
const has = name => argv.includes(`--${name}`);
const option = name => {
  const hit = argv.find(arg => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const splitList = value => new Set(value.split(',').map(item => item.trim()).filter(Boolean));

const only = splitList(option('only'));
const skip = splitList(option('skip'));
const online = has('online');
const skipVerify = has('skip-verify');
const buildFirst = has('build');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function stepSelected(name) {
  if (only.size > 0) return only.has(name);
  return !skip.has(name);
}

/**
 * 运行一条命令并把输出写进独立日志。
 * @returns {Promise<{status: 'passed'|'failed'|'skipped', code: number|null, durationMs: number, logPath?: string, reason?: string}>}
 */
function runStep(name, command, commandArgs, options = {}) {
  const { timeoutMs = 10 * 60 * 1000, reuseLog = false } = options;
  if (!stepSelected(name)) {
    return Promise.resolve({ status: 'skipped', code: null, durationMs: 0, reason: '未选中（--only/--skip）' });
  }

  const logPath = path.join(LOG_DIR, `${name}.log`);
  ensureDir(LOG_DIR);
  if (!reuseLog) fs.writeFileSync(logPath, '');
  const logStream = fs.openSync(logPath, 'a');
  const startedAt = Date.now();

  console.log(`\n[verify-all] ▶ ${name}: ${command} ${commandArgs.join(' ')}`);

  return new Promise(resolve => {
    const child = spawn(command, commandArgs, {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', logStream, logStream],
      shell: IS_WINDOWS && command === 'npm'
    });

    let settled = false;
    const finish = (status, code, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.closeSync(logStream); } catch (_error) { /* 已关闭 */ }
      const durationMs = Date.now() - startedAt;
      const icon = status === 'passed' ? '✔' : '✖';
      console.log(`[verify-all] ${icon} ${name} (${(durationMs / 1000).toFixed(1)}s)`);
      if (status === 'failed') {
        const tail = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-15).join('\n');
        console.log(`${tail}\n[verify-all] 完整日志: ${path.relative(ROOT, logPath)}`);
      }
      resolve({ status, code, durationMs, ...(reason ? { reason } : {}), logPath });
    };

    const timer = setTimeout(() => {
      if (IS_WINDOWS && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
      finish('failed', null, `超时（${Math.round(timeoutMs / 1000)}s）`);
    }, timeoutMs);

    child.once('error', error => finish('failed', null, error.message));
    child.once('exit', code => finish(code === 0 ? 'passed' : 'failed', code));
  });
}

function skipStep(name, reason) {
  if (!stepSelected(name)) {
    return { name, status: 'skipped', durationMs: 0, reason: '未选中（--only/--skip）' };
  }
  console.log(`[verify-all] ↷ ${name}: ${reason}`);
  return { name, status: 'skipped', durationMs: 0, reason };
}

function listenerPids(port) {
  if (!IS_WINDOWS) return [];
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || !result.stdout) return [];
  const pids = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.includes(`:${port}`) || !/LISTENING/i.test(line)) continue;
    const pid = line.trim().split(/\s+/).pop();
    if (pid && pid !== '0') pids.add(Number(pid));
  }
  return [...pids];
}

function killTree(pid) {
  if (!IS_WINDOWS) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 本仓库 node_modules 下的 Electron 进程。
 * 审计脚本 kill 的是父进程，渲染/GPU 子进程可能继续存活并占着 sakurafall-dev 的单实例锁。
 */
function projectElectronPids() {
  if (!IS_WINDOWS) return new Set();
  const pattern = `${ROOT}\\node_modules\\electron\\dist\\*`;
  const command = [
    'Get-CimInstance Win32_Process -Filter "Name=\'electron.exe\'"',
    `| Where-Object { $_.ExecutablePath -like '${pattern}' }`,
    '| ForEach-Object { $_.ProcessId }'
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true
  });
  if (result.status !== 0 || !result.stdout) return new Set();
  return new Set(result.stdout.split(/\s+/).map(Number).filter(Boolean));
}

/** 只清理本步骤新增的进程，避免误杀用户自己开着的开发实例。 */
function cleanupNewProcesses(beforePids) {
  if (!IS_WINDOWS) return;
  const killed = new Set();
  for (const pid of projectElectronPids()) {
    if (beforePids.has(pid) || killed.has(pid)) continue;
    killTree(pid);
    killed.add(pid);
  }
  for (const port of AUDIT_PORTS) {
    for (const pid of listenerPids(port)) {
      if (killed.has(pid)) continue;
      killTree(pid);
      killed.add(pid);
    }
  }
  if (killed.size > 0) console.log(`[verify-all] 清理残留审计进程 ${killed.size} 个`);
}

function printHelp() {
  console.log([
    '用法: node scripts/verify-all.js [选项]',
    '',
    '默认: lint + verify + 打包产物四项审计 + 滚动审计（不访问外网）',
    '',
    '  --build          先执行 npm run build（渲染器 + Windows 安装包）',
    '  --online         追加目录筛选审计（依赖真实 Bangumi/镜像）',
    '  --skip-verify    跳过 lint 与 verify，直接复用现有产物审计',
    '  --only=a,b       只执行指定步骤',
    '  --skip=a,b       跳过指定步骤',
    '  --help           显示本帮助',
    '',
    '步骤名: lint, verify, build, audit-production, audit-lifecycle,',
    '        audit-playback, audit-player-memory, audit-scroll, audit-catalog'
  ].join('\n'));
}

async function main() {
  if (has('help')) {
    printHelp();
    return;
  }
  ensureDir(LOG_DIR);
  const startedAt = Date.now();
  const results = [];
  const record = (name, result) => {
    results.push({ name, ...result });
  };

  console.log('[verify-all] 根目录: ' + ROOT);
  console.log('[verify-all] 模式: ' + [
    skipVerify ? '跳过 verify' : '完整 verify',
    buildFirst ? '重新打包' : '复用现有产物',
    online ? '含在线审计' : '仅本地审计'
  ].join(' / '));

  if (!skipVerify) {
    record('lint', await runStep('lint', 'npm', ['run', 'lint'], { timeoutMs: 5 * 60 * 1000 }));
    record('verify', await runStep('verify', 'npm', ['run', 'verify'], { timeoutMs: 20 * 60 * 1000 }));
  } else {
    record('lint', skipStep('lint', '--skip-verify'));
    record('verify', skipStep('verify', '--skip-verify'));
  }

  if (buildFirst) {
    record('build', await runStep('build', 'npm', ['run', 'build'], { timeoutMs: 25 * 60 * 1000 }));
  } else {
    record('build', skipStep('build', '未指定 --build（复用 dist-app）'));
  }

  const packagedReady = fs.existsSync(PACKAGED_EXE);
  const rendererReady = fs.existsSync(RENDERER_BUILD);
  const auditSteps = [
    ['audit-production', 'scripts/production-performance-audit.js', 8 * 60 * 1000],
    ['audit-lifecycle', 'scripts/production-route-lifecycle-audit.js', 8 * 60 * 1000],
    ['audit-playback', 'scripts/production-playback-performance-audit.js', 12 * 60 * 1000],
    ['audit-player-memory', 'scripts/production-player-memory-audit.js', 12 * 60 * 1000]
  ];

  // 审计脚本会启动打包程序，彼此之间需要留出退出时间；否则后一个实例可能
  // 抢不到 sakurafall-dev 的单实例锁，表现为页面空白、首批卡片为 0。
  const preexistingElectron = projectElectronPids();
  if (preexistingElectron.size > 0) {
    console.log(`[verify-all] 注意: 检测到 ${preexistingElectron.size} 个已运行的本项目 Electron 进程`);
  }

  for (const [name, script, timeoutMs] of auditSteps) {
    if (!packagedReady) {
      record(name, skipStep(name, `缺少打包产物 ${path.relative(ROOT, PACKAGED_EXE)}（先跑 --build）`));
      continue;
    }
    await delay(1500);
    const beforePids = projectElectronPids();
    record(name, await runStep(name, process.execPath, [script], { timeoutMs }));
    await delay(1500);
    cleanupNewProcesses(beforePids);
  }

  if (!rendererReady) {
    record('audit-scroll', skipStep('audit-scroll', '缺少 dist/renderer（先跑 npm run build:renderer）'));
  } else if (preexistingElectron.size > 0) {
    record('audit-scroll', skipStep('audit-scroll', '已有本项目 Electron 实例占用 sakurafall-dev 单实例锁，请关闭后重跑'));
  } else if (listenerPids(5173).length > 0) {
    record('audit-scroll', skipStep('audit-scroll', '端口 5173 已被占用，测量结果会指向非本次构建'));
  } else {
    const beforePids = projectElectronPids();
    record('audit-scroll', await runStep('audit-scroll', process.execPath, ['scripts/scroll-performance-audit.js'], { timeoutMs: 8 * 60 * 1000 }));
    await delay(1500);
    cleanupNewProcesses(beforePids);
    for (const pid of listenerPids(5173)) killTree(pid);
  }

  if (online) {
    record('audit-catalog', await runStep('audit-catalog', process.execPath, ['scripts/audit-catalog-filters.js'], { timeoutMs: 10 * 60 * 1000 }));
  } else {
    record('audit-catalog', skipStep('audit-catalog', '依赖真实 Bangumi/镜像，加 --online 启用'));
  }

  const summary = results.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, {});
  const report = {
    generatedAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    durationMs: Date.now() - startedAt,
    options: { skipVerify, buildFirst, online, only: [...only], skip: [...skip] },
    summary,
    steps: results
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  console.log('\n[verify-all] ===== 汇总 =====');
  for (const item of results) {
    const suffix = item.reason ? ` — ${item.reason}` : (item.status === 'failed' ? ` — exit ${item.code}` : '');
    console.log(`${item.status.padEnd(7)} ${item.name}${suffix}`);
  }
  console.log(`[verify-all] 通过 ${summary.passed || 0} / 失败 ${summary.failed || 0} / 跳过 ${summary.skipped || 0}`);
  console.log(`[verify-all] 报告: ${path.relative(ROOT, REPORT_PATH)}`);

  if (summary.failed) process.exitCode = 1;
}

main().catch(error => {
  console.error('[verify-all] 编排失败:', error.stack || error.message);
  process.exitCode = 1;
});
