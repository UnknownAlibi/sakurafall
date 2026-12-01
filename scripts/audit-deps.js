#!/usr/bin/env node
/**
 * 生产依赖安全审计：把生产依赖树里的「包名 + 版本」批量查询 npm 官方漏洞通告接口
 * （与 npm audit 用的是同一个接口），只豁免白名单里上游暂无补丁的已知公告，其余一律失败。
 *
 * 为什么不直接用 yarn audit / npm audit：
 * - 仓库以 yarn.lock 为唯一锁文件，npm audit 需要 package-lock.json；
 * - yarn audit 不能按公告豁免，webtorrent 传递的 ip 会永久把门禁打红。
 *
 * 依赖树取自本机实际安装的 node_modules（npm ls --omit=dev），也就是打包时真正
 * 带进安装包的那部分。只检查生产依赖；需要联网；只读查询，不修改任何文件。
 *
 * 用法：node scripts/audit-deps.js
 * 退出码：0 无未豁免公告；1 存在未豁免公告；2 审计本身失败（离线、依赖树不完整等）。
 */

const { spawnSync } = require('node:child_process');

const IS_WINDOWS = process.platform === 'win32';
const ADVISORY_ENDPOINT = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';

// 已知上游暂无补丁、评估后接受的生产依赖公告：键为包名，值为允许的公告 URL。
// 同一个包出现新公告时仍会失败；上游发布修复后请连同对应条目一起移除。
const ACCEPTED_ADVISORIES = {
  // webtorrent → bittorrent-tracker 传递依赖：ip 的 isPublic 判定问题，最新版仍受影响
  ip: new Set(['https://github.com/advisories/GHSA-2p57-rm9w-gvfp'])
};

/** 生产依赖树 → Map<包名, Set<版本>>。npm ls 在依赖树有问题时以非 0 退出，但 JSON 仍会输出。 */
function collectProductionPackages() {
  const result = spawnSync('npm', ['ls', '--all', '--json', '--omit=dev'], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    shell: IS_WINDOWS
  });
  if (!result.stdout) {
    throw new Error(result.stderr?.trim() || 'npm ls 没有返回结果');
  }

  let tree;
  try {
    tree = JSON.parse(result.stdout);
  } catch (_error) {
    throw new Error('npm ls 输出不是合法 JSON（依赖树可能尚未安装）');
  }

  const packages = new Map();
  (function walk(dependencies) {
    for (const [name, info] of Object.entries(dependencies || {})) {
      if (info.version) {
        if (!packages.has(name)) packages.set(name, new Set());
        packages.get(name).add(info.version);
      }
      walk(info.dependencies);
    }
  })(tree.dependencies);

  if (packages.size === 0) throw new Error('没有读到任何生产依赖，请先安装依赖');
  return packages;
}

async function queryAdvisories(packages) {
  const body = Object.fromEntries([...packages].map(([name, versions]) => [name, [...versions]]));
  const response = await fetch(ADVISORY_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30 * 1000)
  });
  if (!response.ok) throw new Error(`漏洞通告接口返回 ${response.status}`);
  return response.json();
}

async function main() {
  const packages = collectProductionPackages();
  const versionCount = [...packages.values()].reduce((sum, versions) => sum + versions.size, 0);
  console.log(`[audit-deps] 检查 ${packages.size} 个生产依赖包（${versionCount} 个版本）`);

  const advisories = await queryAdvisories(packages);

  const accepted = [];
  const blocking = [];
  for (const [name, list] of Object.entries(advisories)) {
    for (const advisory of list) {
      const entry = {
        severity: advisory.severity || 'unknown',
        name,
        vulnerableVersions: advisory.vulnerable_versions,
        title: advisory.title,
        url: advisory.url
      };
      (ACCEPTED_ADVISORIES[name]?.has(advisory.url) ? accepted : blocking).push(entry);
    }
  }

  for (const entry of accepted) {
    console.log(`[audit-deps] 已豁免  ${entry.severity}  ${entry.name} ${entry.vulnerableVersions}  ${entry.title}`);
    console.log(`[audit-deps]           ${entry.url}`);
  }
  for (const entry of blocking) {
    console.error(`[audit-deps] ${entry.severity}  ${entry.name} ${entry.vulnerableVersions}  ${entry.title}`);
    console.error(`[audit-deps]           ${entry.url}`);
  }

  if (blocking.length > 0) {
    console.error(`[audit-deps] ${blocking.length} 条未豁免公告：请升级依赖；确认上游无补丁后再加入白名单`);
    process.exitCode = 1;
    return;
  }
  console.log(`[audit-deps] 通过（豁免 ${accepted.length} 条已知公告）`);
}

main().catch(error => {
  console.error(`[audit-deps] 审计失败: ${error.message}`);
  process.exitCode = 2;
});
