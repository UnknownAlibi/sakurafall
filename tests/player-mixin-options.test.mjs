import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileScript, parse } from 'vue/compiler-sfc';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/**
 * 把 SFC 的 <script> 编译成能在 Node 里求值的模块，返回组件选项对象：
 * 子组件（.vue）替换为空壳，相对路径改成绝对 file URL，裸依赖改成其 CJS 入口。
 * 这样拿到的是真实求值后的选项，而不是对源码做正则猜测。
 */
async function importSfcOptions(relativePath) {
  const filename = path.join(root, relativePath);
  const { descriptor, errors } = parse(fs.readFileSync(filename, 'utf8'), { filename });
  assert.deepEqual(errors, [], `${relativePath} 解析失败`);
  const compiled = compileScript(descriptor, { id: 'mixin-options-guard' }).content;
  const stub = `data:text/javascript;charset=utf-8,${encodeURIComponent('export default {};')}`;
  const code = compiled
    .replace(/from\s+['"](\.{1,2}\/[^'"]+\.vue)['"]/g, () => `from '${stub}'`)
    .replace(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g, (_match, specifier) => (
      `from '${pathToFileURL(path.resolve(path.dirname(filename), specifier)).href}'`
    ))
    .replace(/import\s*\{([^}]+)\}\s*from\s+['"]vuex['"];?/g, (_match, names) => (
      `import __vuex from '${pathToFileURL(require.resolve('vuex')).href}';\nconst {${names}} = __vuex;`
    ));
  return (await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`)).default;
}

/** 选项名 → 定义它的成员列表（mixins 按声明顺序编号，component 为组件自身）。 */
function optionOwners(component) {
  const members = [
    ...(component.mixins || []).map((options, index) => ({ name: `mixins[${index}]`, options })),
    { name: 'component', options: component }
  ];
  const owners = new Map();
  for (const { name, options } of members) {
    const groups = {
      data: options.data ? Object.keys(options.data.call({}) || {}) : [],
      computed: Object.keys(options.computed || {}),
      methods: Object.keys(options.methods || {}),
      watch: Object.keys(options.watch || {})
    };
    for (const [group, keys] of Object.entries(groups)) {
      for (const key of keys) {
        const id = `${group}.${key}`;
        owners.set(id, [...(owners.get(id) || []), name]);
      }
    }
  }
  return owners;
}

test('VideoPlayer mixins and the component define disjoint option keys', async () => {
  // 组件 data() 读取 localStorage 偏好；Node 环境补一个最小实现。
  const hadLocalStorage = 'localStorage' in globalThis;
  if (!hadLocalStorage) globalThis.localStorage = { getItem: () => null, setItem() {} };
  try {
    const component = await importSfcOptions('src/renderer/components/Player/VideoPlayer.vue');
    assert.ok(Array.isArray(component.mixins) && component.mixins.length >= 6, '播放器应通过 mixin 拆分职责');
    // mixin 合并时后声明的成员会静默覆盖先声明的同名选项；职责拆分后一旦两边都定义了
    // 同一个 data / computed / method，被覆盖的那份逻辑就再也不会执行。
    const collisions = [...optionOwners(component)].filter(([, owners]) => owners.length > 1);
    assert.deepEqual(collisions, [], '播放器 mixin 与组件之间存在同名选项');
  } finally {
    if (!hadLocalStorage) delete globalThis.localStorage;
  }
});
