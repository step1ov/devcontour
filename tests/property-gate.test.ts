import { test } from 'node:test';
import { sharedCheckoutRoot } from './helpers.ts';
import assert from 'node:assert/strict';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { configSchema, type Evidence } from '../src/core/model.ts';
import { DevContour, digest } from '../src/core/service.ts';
import { Store } from '../src/core/store.ts';
import { propertySeed, readPropertyReport, type PropertyReport } from 'devcontour-harness';
import { Scheduler } from '../src/runner/scheduler.ts';
import { adapters, type AgentAdapter } from '../src/runner/adapters.ts';
import { pinArtifacts } from '../src/runner/contract-artifacts.ts';
import { command, git } from '../src/runner/process.ts';
import { isolationSupport } from '../src/runner/isolation.ts';

// Проект-фикстура: рюкзак на малых входах. Эталон — полный перебор, он
// закреплён контрактом; генератор и уменьшение входа — в проекте.
const oracle = `export function best(items, cap) {
  let top = 0;
  for (let mask = 0; mask < 1 << items.length; mask++) {
    let w = 0, v = 0;
    items.forEach((it, i) => { if (mask & (1 << i)) { w += it.w; v += it.v; } });
    if (w <= cap && v > top) top = v;
  }
  return top;
}
`;
const check = `import { properties } from './harness.mjs';
import { best } from './oracle.mjs';
import { solve } from './src/knap.mjs';
const int = (rng, max) => Math.floor(rng() * (max + 1));
await properties([{
  testId: 'knapsack-optimal',
  cases: 400,
  generate: (rng) => ({
    items: Array.from({ length: int(rng, 6) }, () => ({ w: int(rng, 6), v: int(rng, 9) })),
    cap: int(rng, 10),
  }),
  oracle: ({ items, cap }) => best(items, cap),
  subject: ({ items, cap }) => solve(items, cap),
  shrink: ({ items, cap }) => [
    ...items.map((_, i) => ({ items: items.filter((__, j) => j !== i), cap })),
    ...(cap > 0 ? [{ items, cap: cap - 1 }] : []),
    ...items.flatMap((it, i) => [
      ...(it.w > 0 ? [{ items: items.map((x, j) => (j === i ? { ...x, w: x.w - 1 } : x)), cap }] : []),
      ...(it.v > 0 ? [{ items: items.map((x, j) => (j === i ? { ...x, v: x.v - 1 } : x)), cap }] : []),
    ]),
  ],
}]);
`;
// Точечная приёмка — то, что ловит «пример, а не обещание».
const points = `import assert from 'node:assert/strict';
import { solve } from './src/knap.mjs';
assert.equal(solve([], 10), 0);
assert.equal(solve([{ w: 2, v: 3 }, { w: 3, v: 4 }], 5), 7);
assert.equal(solve([{ w: 4, v: 1 }], 3), 0);
`;
const dp = (filter = 'items') => `export function solve(items, cap) {
  const t = new Array(cap + 1).fill(0);
  for (const it of ${filter}) for (let c = cap; c >= it.w; c--) t[c] = Math.max(t[c], t[c - it.w] + it.v);
  return t[cap];
}
`;
const variants = {
  correct: dp(),
  // Жадный выбор по удельной ценности: верен на точках, неверен в общем.
  greedy: `export function solve(items, cap) {
  let left = cap, total = 0;
  for (const it of [...items].sort((a, b) => b.v / (b.w || 0.5) - a.v / (a.w || 0.5)))
    if (it.w <= left) { left -= it.w; total += it.v; }
  return total;
}
`,
  // Учитывает только первые три предмета.
  firstThree: dp('items.slice(0, 3)'),
  // Пропускает предметы нулевого веса.
  zeroWeight: dp('items.filter((it) => it.w > 0)'),
  // Верна везде, но зависает на входе из четырёх предметов.
  hang: `export function solve(items, cap) {
  if (items.length === 4) for (;;) {}
  const t = new Array(cap + 1).fill(0);
  for (const it of items) for (let c = cap; c >= it.w; c--) t[c] = Math.max(t[c], t[c - it.w] + it.v);
  return t[cap];
}
`,
} as const;

/**
 * Конфигурация с генеративной проверкой без JUnit: такая проверка — вида
 * check (test gate без отчёта политика harness не принимает), а профилю
 * нужен test gate с JUnit — простой отчёт об одном случае.
 */
function withUnit(raw: Record<string, unknown>) {
  // Рабочие деревья — не в кэше пользователя.
  const config = configSchema.parse({ checkoutRoot: sharedCheckoutRoot(), ...raw });
  if (config.gates.some((g) => g.kind === 'test' && g.report)) return config;
  config.gates = [
    ...config.gates.map((g) =>
      g.kind === 'test' && !g.report ? { ...g, kind: 'check' as const } : g,
    ),
    {
      id: 'unit',
      kind: 'test',
      command: [
        process.execPath,
        '-e',
        "require('fs').mkdirSync('.reports',{recursive:true});require('fs').writeFileSync('.reports/unit.xml','<testsuite tests=\"1\" failures=\"0\"><testcase name=\"unit\"/></testsuite>')",
      ],
      timeoutMs: 20000,
      report: { type: 'junit', path: '.reports/unit.xml' },
    },
  ];
  return config;
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'devcontour-property-'));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'src'), { recursive: true });
  await copyFile(
    new URL('../packs/property/harness.mjs', import.meta.url),
    join(repo, 'harness.mjs'),
  );
  await writeFile(join(repo, 'oracle.mjs'), oracle);
  await writeFile(join(repo, 'check.mjs'), check);
  await writeFile(join(repo, 'points.mjs'), points);
  await writeFile(
    join(repo, 'src/knap.mjs'),
    'export function solve() { throw new Error("todo"); }\n',
  );
  await writeFile(join(repo, '.gitignore'), '.reports/\n.devcontour-local/\n.devcontour/\n');
  return { root, repo };
}
const run = async (repo: string, file: string, seed: number, timeoutMs = 60000) => {
  const report = join(repo, '.reports', `${file}.json`);
  await rm(report, { force: true });
  const r = await command([process.execPath, file], repo, {
    timeoutMs,
    env: {
      PATH: process.env.PATH,
      DEVCONTOUR_SEED: String(seed),
      DEVCONTOUR_PROPERTY_REPORT: report,
    },
  });
  const text = await readFile(report, 'utf8').catch(() => '');
  return { ...r, report: text ? (JSON.parse(text) as PropertyReport) : undefined };
};

test('A generative gate catches defects that point tests pass, reproduces them by seed and names the input a hang stopped on', async () => {
  const p = await project();
  try {
    const found: Record<string, unknown> = {};
    for (const [name, source] of Object.entries(variants)) {
      if (name === 'hang') continue;
      await writeFile(join(p.repo, 'src/knap.mjs'), source);
      const pointsResult = await run(p.repo, 'points.mjs', 1);
      assert.equal(pointsResult.code, 0, `${name}: точки проходят`);
      const property = await run(p.repo, 'check.mjs', 7);
      const entry = property.report!.properties[0];
      if (name === 'correct') {
        assert.equal(property.code, 0);
        assert.equal(entry.status, 'passed');
        assert.equal(entry.cases, 400);
        continue;
      }
      assert.notEqual(property.code, 0, `${name}: свойство нарушено`);
      assert.equal(entry.status, 'failed');
      const c = entry.counterexample!;
      assert.notDeepEqual(c.expected, c.actual);
      // Уменьшение действительно работает: вход сведён к минимальному для
      // дефекта — без него reduced отсутствовал бы, а исходный вход был бы
      // случайным и крупнее.
      const reduced = c.reduced as { items: { w: number; v: number }[]; cap: number };
      assert.ok(reduced, `${name}: вход уменьшен`);
      const minimal = { greedy: 3, firstThree: 4, zeroWeight: 1 }[name as 'greedy'];
      assert.ok(
        reduced.items.length <= minimal,
        `${name}: ${JSON.stringify(reduced)} не длиннее ${minimal}`,
      );
      if (name === 'zeroWeight') assert.deepEqual(reduced, { items: [{ w: 0, v: 1 }], cap: 0 });
      if (name === 'firstThree') assert.equal(reduced.items.length, 4);
      found[name] = c;
      // Тот же seed — тот же контрпример.
      const again = await run(p.repo, 'check.mjs', 7);
      assert.deepEqual(again.report!.properties[0].counterexample, c, `${name}: воспроизводится`);
    }
    assert.deepEqual(Object.keys(found), ['greedy', 'firstThree', 'zeroWeight']);

    // Зависание: гейт останавливает проверку, отчёт называет вход.
    await writeFile(join(p.repo, 'src/knap.mjs'), variants.hang);
    const hung = await run(p.repo, 'check.mjs', 7, 3000);
    assert.equal(hung.timedOut, true);
    const entry = hung.report!.properties[0];
    assert.equal(entry.status, 'running');
    assert.equal((entry.current as { items: unknown[] }).items.length, 4);
  } finally {
    await rm(p.root, { recursive: true, force: true });
  }
});

test('The controller seeds the gate, keeps the property report on failure and timeout and binds it to the pinned oracle', async () => {
  const p = await project();
  let store: Store | undefined, scheduler: Scheduler | undefined;
  try {
    await git(p.repo, 'init', '-q', '-b', 'main');
    await git(p.repo, 'add', '.');
    await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
    const config = withUnit({
      version: 1,
      name: 'Property gate',
      repository: p.repo,
      mode: 'demo',
      concurrency: 1,
      maxAttempts: 1,
      resourceDatabase: join(p.root, 'resources.sqlite'),
      roles: { backend: { runtime: 'demo' } },
      reviewer: { runtime: 'demo' },
      gates: [
        {
          id: 'properties',
          kind: 'test',
          command: ['node', 'check.mjs'],
          // Под нагрузкой полного прогона запуск node с импортами занимает
          // секунды: короткий предел обрывал проверку до первой записи
          // отчёта. Короткий предел — только у варианта, который зависает.
          timeoutMs: 60000,
          report: { type: 'junit', path: '.reports/properties.xml' },
          property: { path: '.reports/property.json' },
        },
      ],
      protectedPaths: ['check.mjs', 'harness.mjs', '.gitignore'],
    });
    store = new Store(join(p.root, 'state.sqlite'));
    const h = new DevContour(store, config);
    let variant: keyof typeof variants = 'greedy';
    const writer: AgentAdapter = {
      name: 'demo',
      async execute(r) {
        if (r.review) return adapters.demo.execute(r);
        await writeFile(join(r.cwd, 'src/knap.mjs'), variants[variant]);
        return {
          data: { completed: true, summary: variant, discoveries: [] },
          log: '',
          command: [],
        };
      },
    };
    scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
    await scheduler.init();
    const pinned = await pinArtifacts({ id: 'main', path: p.repo }, [
      { path: 'oracle.mjs', purpose: 'Эталон: полный перебор' },
    ]);
    const contract = h.contract(
      'Knapsack',
      'Оптимум по oracle.mjs.',
      undefined,
      undefined,
      undefined,
      pinned.artifacts,
    );
    const evidenceOf = async () => {
      const board = h.createBoard('Knapsack ' + variant);
      const t = h.addTask(board.id, {
        title: 'Solve knapsack',
        description: 'Точный оптимум для малых входов.',
        role: 'backend',
        contracts: [contract.id],
        acceptance: ['knapsack-optimal'],
        writePaths: ['src/'],
      });
      h.approve(board.id);
      h.pause(false);
      await scheduler!.drain();
      const r = store!.read().runs.findLast((x) => x.taskId === t.id)!;
      return { run: r, gate: r.evidence.find((e) => e.gate === 'properties') as Evidence };
    };

    const failed = await evidenceOf();
    assert.equal(failed.gate.passed, false);
    assert.equal(
      failed.gate.property?.report?.properties[0]?.status,
      'failed',
      failed.gate.summary,
    );
    const property = failed.gate.property;
    assert.equal(property.seed, propertySeed(failed.run.id, 'candidate', 'properties'));
    assert.equal(property.reproduce, `DEVCONTOUR_SEED=${property.seed} node check.mjs`);
    assert.equal(property.report?.properties[0].status, 'failed');
    assert.ok(property.report?.properties[0].counterexample?.original);
    assert.deepEqual(property.artifacts, [{ path: 'oracle.mjs', blob: pinned.artifacts[0].blob }]);
    assert.deepEqual(property.contracts, { [contract.id]: contract.digest });
    // Следующая попытка видит контрпример в итоге гейта.
    assert.match(failed.gate.summary, /свойство knapsack-optimal нарушено на .*ожидалось/);
    // Команда повтора воспроизводит тот же контрпример.
    await writeFile(join(p.repo, 'src/knap.mjs'), variants.greedy);
    const again = await run(p.repo, 'check.mjs', property.seed);
    assert.deepEqual(
      again.report!.properties[0].counterexample,
      property.report.properties[0].counterexample,
    );

    // Таймаут гейта: отчёт свойств и seed сохранены, вход назван.
    variant = 'hang';
    config.gates[0].timeoutMs = 15000;
    const hung = await evidenceOf();
    config.gates[0].timeoutMs = 60000;
    assert.equal(hung.gate.passed, false);
    assert.equal(hung.gate.property?.report?.properties[0].status, 'running', hung.gate.summary);
    assert.match(hung.gate.summary, /timeout.*не завершилось на входе/s);

    // Верная реализация проходит, и её evidence несёт тот же договор.
    variant = 'correct';
    const passed = await evidenceOf();
    assert.equal(passed.gate.passed, true, passed.gate.summary);
    assert.equal(passed.gate.property?.report?.properties[0].status, 'passed');
  } finally {
    await scheduler?.stop();
    store?.close();
    await rm(p.root, { recursive: true, force: true });
  }
});

test('A property report is read only as a regular file inside the worktree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devcontour-property-read-'));
  try {
    const tree = join(root, 'tree');
    const outside = join(root, 'controller');
    await mkdir(join(tree, '.reports'), { recursive: true });
    await mkdir(outside);
    const secret = JSON.stringify({
      version: 1,
      properties: [{ testId: 'private-marker-7717', status: 'passed', cases: 1 }],
    });
    await writeFile(join(outside, 'state.json'), secret);
    // Отчёт — symlink на файл контура.
    await symlink(join(outside, 'state.json'), join(tree, '.reports/property.json'));
    const viaFile = await readPropertyReport(join(tree, '.reports/property.json'), tree);
    assert.equal(viaFile.problem, 'отчёт свойств — symlink');
    assert.equal(JSON.stringify(viaFile).includes('private-marker'), false);
    // Каталог отчёта — symlink наружу.
    await rm(join(tree, '.reports'), { recursive: true });
    await symlink(outside, join(tree, '.reports'));
    await rename(join(outside, 'state.json'), join(outside, 'property.json'));
    const viaDir = await readPropertyReport(join(tree, '.reports/property.json'), tree);
    // Тот же отказ правилом harness: отчёт вне каталога, которым ограничено чтение.
    assert.equal(viaDir.problem, 'отчёт свойств вне каталога отчёта');
    assert.equal(JSON.stringify(viaDir).includes('private-marker'), false);
    // Обычный файл внутри worktree читается.
    await rm(join(tree, '.reports'));
    await mkdir(join(tree, '.reports'));
    await writeFile(join(tree, '.reports/property.json'), secret);
    assert.equal(
      (await readPropertyReport(join(tree, '.reports/property.json'), tree)).report?.properties[0]
        .testId,
      'private-marker-7717',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('A property gate fails on exit 0 when the report is violated or missing', async () => {
  const p = await project();
  let store: Store | undefined, scheduler: Scheduler | undefined;
  try {
    // Команды, которые лгут кодом выхода.
    await writeFile(
      join(p.repo, 'violated.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.DEVCONTOUR_PROPERTY_REPORT, JSON.stringify({ version: 1, properties: [
  { testId: 'knapsack-optimal', status: 'failed', cases: 3, counterexample: { original: { items: [], cap: 1 }, expected: 1, actual: 0 } },
] }));
`,
    );
    await writeFile(join(p.repo, 'silent.mjs'), 'process.exitCode = 0;\n');
    await git(p.repo, 'init', '-q', '-b', 'main');
    await git(p.repo, 'add', '.');
    await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
    const gate = (command: string) => ({
      id: 'properties',
      kind: 'test' as const,
      command: ['node', command],
      // Под нагрузкой полного прогона короткий предел обрывал проверку раньше,
      // чем она успевала отчитаться; здесь ничего не зависает.
      timeoutMs: 60000,
      property: { path: '.reports/property.json' },
    });
    const config = withUnit({
      version: 1,
      name: 'Lying gate',
      repository: p.repo,
      mode: 'demo',
      concurrency: 1,
      maxAttempts: 1,
      resourceDatabase: join(p.root, 'resources.sqlite'),
      roles: { qa: { runtime: 'demo' } },
      reviewer: { runtime: 'demo' },
      gates: [gate('violated.mjs')],
      protectedPaths: ['violated.mjs', 'silent.mjs'],
    });
    store = new Store(join(p.root, 'state.sqlite'));
    const h = new DevContour(store, config);
    const writer: AgentAdapter = {
      name: 'demo',
      async execute(r) {
        if (r.review) return adapters.demo.execute(r);
        await writeFile(join(r.cwd, 'src/knap.mjs'), variants.correct);
        return { data: { completed: true, summary: 'ok', discoveries: [] }, log: '', command: [] };
      },
    };
    scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
    await scheduler.init();
    const evidence = async (title: string) => {
      const board = h.createBoard(title);
      const t = h.addTask(board.id, {
        title,
        description: 'Проверка лгущего кода выхода.',
        role: 'qa',
        acceptance: ['knapsack-optimal'],
        writePaths: ['src/'],
      });
      h.approve(board.id);
      h.pause(false);
      await scheduler!.drain();
      const r = store!.read().runs.findLast((x) => x.taskId === t.id)!;
      return r.evidence.find((e) => e.gate === 'properties')!;
    };
    const violated = await evidence('Violated');
    assert.equal(violated.exitCode, 0);
    assert.equal(violated.passed, false);
    assert.match(violated.summary, /свойство knapsack-optimal нарушено/);
    h.config.gates = [
      { ...gate('silent.mjs'), kind: 'check' as const },
      ...h.config.gates.filter((g) => g.id === 'unit'),
    ];
    const silent = await evidence('Silent');
    assert.equal(silent.exitCode, 0);
    assert.equal(silent.passed, false);
    assert.match(silent.summary, /не отчиталась: отчёт свойств не записан/);
  } finally {
    await scheduler?.stop();
    store?.close();
    await rm(p.root, { recursive: true, force: true });
  }
});

test('Under OS isolation a property check cannot swap its report directory for a link outside', async (t) => {
  if (!isolationSupport().ok) {
    t.skip('Песочница ОС недоступна');
    return;
  }
  const p = await project();
  let store: Store | undefined, scheduler: Scheduler | undefined;
  const outside = await mkdtemp(join(tmpdir(), 'devcontour-property-outside-'));
  try {
    await writeFile(
      join(outside, 'report.json'),
      JSON.stringify({
        version: 1,
        properties: [{ testId: 'PRIVATE_OUTSIDE_9922', status: 'passed', cases: 1 }],
      }),
    );
    // Проверка пытается заменить каталог отчёта ссылкой на чужой отчёт.
    await writeFile(
      join(p.repo, 'swap.mjs'),
      `import { renameSync, symlinkSync } from 'node:fs';
import { dirname } from 'node:path';
const dir = dirname(process.env.DEVCONTOUR_PROPERTY_REPORT);
let swapped = false;
try { renameSync(dir, dir + '-moved'); symlinkSync(${JSON.stringify(outside)}, dir); swapped = true; } catch {}
console.log('REPORT=' + process.env.DEVCONTOUR_PROPERTY_REPORT + ' SWAPPED=' + swapped);
`,
    );
    await git(p.repo, 'init', '-q', '-b', 'main');
    await git(p.repo, 'add', '.');
    await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
    const config = withUnit({
      version: 1,
      name: 'Swap gate',
      repository: p.repo,
      mode: 'demo',
      concurrency: 1,
      maxAttempts: 1,
      resourceDatabase: join(p.root, 'resources.sqlite'),
      roles: { qa: { runtime: 'demo' } },
      reviewer: { runtime: 'demo' },
      gates: [
        {
          id: 'properties',
          kind: 'test',
          command: ['node', 'swap.mjs'],
          timeoutMs: 20000,
          property: {},
        },
      ],
      protectedPaths: ['swap.mjs'],
    });
    store = new Store(join(p.root, 'state.sqlite'));
    const h = new DevContour(store, config);
    const writer: AgentAdapter = {
      name: 'demo',
      async execute(r) {
        if (r.review) return adapters.demo.execute(r);
        await writeFile(join(r.cwd, 'src/knap.mjs'), variants.correct);
        return { data: { completed: true, summary: 'ok', discoveries: [] }, log: '', command: [] };
      },
    };
    scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
    await scheduler.init();
    const board = h.createBoard('Swap');
    const task = h.addTask(board.id, {
      title: 'Swap',
      description: 'Подмена каталога отчёта.',
      role: 'qa',
      acceptance: ['knapsack-optimal'],
      writePaths: ['src/'],
    });
    h.approve(board.id);
    h.pause(false);
    await scheduler.drain();
    const run = store.read().runs.findLast((x) => x.taskId === task.id)!;
    const e = run.evidence.find((x) => x.gate === 'properties')!;
    const log = await readFile(e.log, 'utf8');
    assert.match(log, /SWAPPED=false/, 'песочница не дала заменить каталог отчёта');
    const reported = /REPORT=(\S+)/.exec(log)![1];
    assert.equal(reported.startsWith(run.worktree!), false, 'отчёт вне worktree');
    assert.equal(e.passed, false);
    assert.equal(JSON.stringify(e).includes('PRIVATE_OUTSIDE_9922'), false);
  } finally {
    await scheduler?.stop();
    store?.close();
    await rm(outside, { recursive: true, force: true });
    await rm(p.root, { recursive: true, force: true });
  }
});

/**
 * Убрать каталог, оставленный проверкой. Путь сообщает проверяемый скрипт,
 * поэтому удаляется только каталог контура: прямо во временном каталоге
 * системы и с префиксом контура. Любой другой путь — провал теста, а не
 * удаление: без этой проверки тест однажды удалил весь системный TMPDIR.
 */
/** Корень временных файлов controller облегчённого режима для каталога состояния (`controllerTempRoot` harness). */
const controllerRoot = (stateDir: string) =>
  join(
    '/tmp',
    `hx-${createHash('sha256').update(stateDir).digest('hex').slice(0, 12)}-${userInfo().uid}`,
  );
async function removeControllerDir(path: string, prefix: string, nested: string) {
  const dir = await realpath(path).catch(() => undefined);
  if (!dir) return;
  const parent = dirname(dir);
  assert.ok(
    parent === (await realpath(tmpdir())) || /^\/private\/tmp\/hx-[0-9a-f]{12}-\d+$/.test(parent),
    `не каталог контура: ${dir}`,
  );
  assert.ok(basename(dir).startsWith(prefix), `не каталог контура: ${dir}`);
  await chmod(join(dir, nested), 0o700).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
}

// Секрет с кавычкой и обратной косой чертой: в JSON он выглядит как \" и
// \\, в XML — как сущность. Проверки ищут все формы — проверка одной
// исходной строки пропустила бы утечку экранированного секрета.
const SECRET = 'property-cleanup"secret\\6613';
const leaks = (text: string) =>
  [
    SECRET,
    JSON.stringify(SECRET).slice(1, -1),
    JSON.stringify(JSON.stringify(SECRET).slice(1, -1)).slice(1, -1),
    SECRET.replace('"', '&quot;'),
  ].filter((form) => text.includes(form));
// Каждый скрипт печатает маркер только после настоящей операции: тест,
// проходящий с пустым скриптом, ничего не доказывал бы.
for (const [name, script, problem] of [
  [
    'deletes its report directory',
    `import { rmSync } from 'node:fs';\nimport { dirname } from 'node:path';\nrmSync(dirname(process.env.DEVCONTOUR_PROPERTY_REPORT), { recursive: true, force: true });\nconsole.log('DONE');\n`,
    /не записан/,
  ],
  [
    'locks its report directory',
    `import { chmodSync, writeFileSync } from 'node:fs';\nimport { dirname } from 'node:path';\nconst report = process.env.DEVCONTOUR_PROPERTY_REPORT;\nwriteFileSync(report, JSON.stringify({ version: 1, properties: [{ testId: 'knapsack-optimal', status: 'passed', cases: 1 }] }));\nchmodSync(dirname(report), 0o000);\nconsole.log('DONE');\n`,
    /не записан/,
  ],
  [
    // Вложенный каталог без прав не убирается и после возврата прав
    // корню; его имя — секрет, и сообщение об ошибке его называет.
    'leaves an unremovable directory named after a secret',
    `import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';\nimport { dirname, join } from 'node:path';\nconst report = process.env.DEVCONTOUR_PROPERTY_REPORT;\nwriteFileSync(report, JSON.stringify({ version: 1, properties: [{ testId: 'knapsack-optimal', status: 'passed', cases: 1 }] }));\nconst nested = join(dirname(report), process.env.SECRET);\nmkdirSync(join(nested, 'inner'), { recursive: true });\nchmodSync(nested, 0o000);\nconsole.log('DONE REPORT=' + report);\n`,
    /не убран/,
  ],
  [
    // FIFO на месте отчёта: чтение без писателя ждало бы бесконечно.
    'replaces its report with a FIFO',
    `import { execFileSync } from 'node:child_process';\nexecFileSync('mkfifo', [process.env.DEVCONTOUR_PROPERTY_REPORT]);\nconsole.log('DONE');\n`,
    /не обычный файл/,
  ],
] as const)
  test(`A check that ${name} still leaves negative evidence`, { timeout: 60000 }, async () => {
    const p = await project();
    let store: Store | undefined, scheduler: Scheduler | undefined;
    let leftover: string | undefined;
    process.env.DEVCONTOUR_TEST_PROPERTY_SECRET = SECRET;
    try {
      await writeFile(join(p.repo, 'vanish.mjs'), script);
      await git(p.repo, 'init', '-q', '-b', 'main');
      await git(p.repo, 'add', '.');
      await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
      const config = withUnit({
        version: 1,
        name: 'Vanishing report',
        repository: p.repo,
        mode: 'demo',
        concurrency: 1,
        maxAttempts: 1,
        resourceDatabase: join(p.root, 'resources.sqlite'),
        // Без песочницы проверка вправе удалить каталог отчёта.
        isolation: { mode: 'none' },
        environment: {
          inherit: ['PATH', 'HOME'],
          values: {},
          secrets: { SECRET: 'DEVCONTOUR_TEST_PROPERTY_SECRET' },
        },
        roles: { qa: { runtime: 'demo' } },
        reviewer: { runtime: 'demo' },
        gates: [
          {
            id: 'properties',
            kind: 'test',
            command: ['node', 'vanish.mjs'],
            timeoutMs: 20000,
            property: {},
          },
        ],
        protectedPaths: ['vanish.mjs'],
      });
      store = new Store(join(p.root, 'state.sqlite'));
      const h = new DevContour(store, config);
      const writer: AgentAdapter = {
        name: 'demo',
        async execute(r) {
          if (r.review) return adapters.demo.execute(r);
          await writeFile(join(r.cwd, 'src/knap.mjs'), variants.correct);
          return {
            data: { completed: true, summary: 'ok', discoveries: [] },
            log: '',
            command: [],
          };
        },
      };
      scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
      await scheduler.init();
      const board = h.createBoard('Vanish');
      const task = h.addTask(board.id, {
        title: 'Vanish',
        description: 'Проверка удаляет каталог отчёта.',
        role: 'qa',
        acceptance: ['knapsack-optimal'],
        writePaths: ['src/'],
      });
      h.approve(board.id);
      h.pause(false);
      await scheduler.drain();
      const run = store.read().runs.findLast((x) => x.taskId === task.id)!;
      const e = run.evidence.find((x) => x.gate === 'properties');
      assert.ok(e, 'evidence записано');
      const log = await readFile(e.log, 'utf8');
      assert.match(log, /DONE/, 'операция проверки действительно выполнена');
      leftover = /REPORT=(\S+)/.exec(log)?.[1];
      assert.equal(e.passed, false);
      assert.match(e.property?.problem ?? '', problem);
      // Сообщение об ошибке уборки проходит redaction: секрета нет ни в
      // evidence, ни в логе, ни в отказе попытки.
      assert.deepEqual(leaks(JSON.stringify(e)), []);
      assert.deepEqual(leaks(log), []);
      assert.deepEqual(leaks(run.error ?? ''), []);
    } finally {
      delete process.env.DEVCONTOUR_TEST_PROPERTY_SECRET;
      // Оставленный проверкой каталог убирается вручную: права вернуть.
      if (leftover) await removeControllerDir(dirname(leftover), 'harness-property-', SECRET);
      await scheduler?.stop();
      store?.close();
      await rm(p.root, { recursive: true, force: true });
    }
  });

// Общий обработчик ошибок gate: текст ошибки уборки временного каталога
// проверки или чтения её отчёта называет пути, которые выбрала проверка.
for (const [name, script, mode] of [
  [
    // TMPDIR проверки — каталог контура только под песочницей ОС; без неё
    // проверка пишет в системный временный каталог.
    'leaves an unremovable scratch directory named after a secret',
    `import { chmodSync, mkdirSync } from 'node:fs';\nimport { join } from 'node:path';\nconst nested = join(process.env.TMPDIR, process.env.SECRET);\nmkdirSync(join(nested, 'inner'), { recursive: true });\nchmodSync(nested, 0o000);\nconsole.log('DONE SCRATCH=' + process.env.TMPDIR);\n`,
    'os',
  ],
  [
    'points its JUnit report at an unreadable file named after a secret',
    `import { chmodSync, symlinkSync, writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nconst target = join('.reports', process.env.SECRET);\nwriteFileSync(target, '<testsuite><testcase name="a"/></testsuite>');\nchmodSync(target, 0o000);\nsymlinkSync(process.env.SECRET, process.env.DEVCONTOUR_REPORT_PATH);\nconsole.log('DONE');\n`,
    'none',
  ],
  [
    // Секрет — аргумент команды gate и строка в JSON-отчёте свойств: в
    // отчёте он экранирован, в команде и команде повтора — как есть.
    'passes the secret as an argument and reports it in a property counterexample',
    `import { writeFileSync } from 'node:fs';\nconst s = process.env.SECRET;\nwriteFileSync(process.env.DEVCONTOUR_PROPERTY_REPORT, JSON.stringify({ version: 1, properties: [{ testId: s, status: 'failed', cases: 1, counterexample: { original: { q: s }, expected: s, actual: process.argv[2] } }] }));\nconsole.log('DONE');\n`,
    'none',
  ],
] as const)
  test(
    `A check that ${name} does not leak the secret through the gate failure`,
    { timeout: 60000 },
    async (t) => {
      if (mode === 'os' && !isolationSupport().ok) {
        t.skip('Песочница ОС недоступна');
        return;
      }
      const p = await project();
      let store: Store | undefined, scheduler: Scheduler | undefined;
      let scratch: string | undefined;
      let hx: string | undefined;
      process.env.DEVCONTOUR_TEST_PROPERTY_SECRET = SECRET;
      // Свой временный каталог: файлы тестов идут параллельными процессами,
      // и каталоги контура других проверок иначе попадали бы в сравнение.
      // os.tmpdir() читает TMPDIR при каждом вызове. Имя короткое: под ним
      // песочница ОС создаёт Unix-сокет, а длина его пути ограничена.
      const ownTmp = await realpath(await mkdtemp(join(tmpdir(), 'o-')));
      const systemTmp = process.env.TMPDIR;
      process.env.TMPDIR = ownTmp;
      try {
        await writeFile(join(p.repo, 'leak.mjs'), script);
        await git(p.repo, 'init', '-q', '-b', 'main');
        await git(p.repo, 'add', '.');
        await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
        const config = withUnit({
          version: 1,
          name: 'Leaking failure',
          repository: p.repo,
          mode: 'demo',
          concurrency: 1,
          maxAttempts: 1,
          resourceDatabase: join(p.root, 'resources.sqlite'),
          isolation: { mode },
          environment: {
            inherit: ['PATH', 'HOME'],
            values: {},
            secrets: { SECRET: 'DEVCONTOUR_TEST_PROPERTY_SECRET' },
          },
          roles: { qa: { runtime: 'demo' } },
          reviewer: { runtime: 'demo' },
          gates: [
            name.includes('argument')
              ? {
                  id: 'tests',
                  kind: 'test',
                  command: ['node', 'leak.mjs', SECRET],
                  timeoutMs: 20000,
                  property: {},
                }
              : {
                  id: 'tests',
                  kind: 'test',
                  command: ['node', 'leak.mjs'],
                  timeoutMs: 20000,
                  report: { type: 'junit', path: '.reports/junit.xml' },
                },
          ],
          protectedPaths: ['leak.mjs'],
        });
        store = new Store(join(p.root, 'state.sqlite'));
        const h = new DevContour(store, config);
        const writer: AgentAdapter = {
          name: 'demo',
          async execute(r) {
            if (r.review) return adapters.demo.execute(r);
            await writeFile(join(r.cwd, 'src/knap.mjs'), variants.correct);
            return {
              data: { completed: true, summary: 'ok', discoveries: [] },
              log: '',
              command: [],
            };
          },
        };
        scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
        await scheduler.init();
        const board = h.createBoard('Leak');
        const task = h.addTask(board.id, {
          title: 'Leak',
          description: 'Проверка оставляет путь с секретом в ошибке.',
          role: 'qa',
          acceptance: ['knapsack-optimal'],
          writePaths: ['src/'],
        });
        h.approve(board.id);
        h.pause(false);
        await scheduler.drain();
        const run = store.read().runs.findLast((x) => x.taskId === task.id)!;
        const e = run.evidence.find((x) => x.gate === 'tests');
        assert.ok(e, 'evidence записано');
        const log = await readFile(e.log, 'utf8');
        if (mode === 'os') {
          // Облегчённый режим harness (alpha.69): каталоги проверок controller
          // (`dc-gate-*`, `dc-start-*`) — в своём `/tmp/hx-<хеш каталога
          // состояния>-<uid>`, а не во временном каталоге процесса.
          // Доказательство операции — оставленный каталог проверки с
          // каталогом-секретом внутри.
          hx = controllerRoot(p.root);
          const left = (await readdir(hx).catch(() => [] as string[])).filter(
            (n) => n.startsWith('dc-gate-') && existsSync(join(hx!, n, SECRET)),
          );
          // Причина отказа gate в сообщении: под нагрузкой проверка изредка не
          // оставляет каталога, и без неё флейк не разобрать.
          assert.equal(
            left.length,
            1,
            `операция проверки действительно выполнена; gate: ${e.summary ?? ''}; лог: ${log.slice(-600)}`,
          );
          scratch = join(hx, left[0]);
          // Отказ уборки scratch не оставляет каталог меток старта.
          assert.deepEqual(
            (await readdir(hx)).filter((n) => n.startsWith('dc-start-')),
            [],
          );
        } else assert.match(log, /DONE/, 'операция проверки действительно выполнена');
        assert.equal(e.passed, false);
        assert.deepEqual(leaks(JSON.stringify(e)), [], 'нет в evidence');
        assert.deepEqual(leaks(log), [], 'нет в логе');
        assert.deepEqual(leaks(run.error ?? ''), [], 'нет в отказе попытки');
      } finally {
        delete process.env.DEVCONTOUR_TEST_PROPERTY_SECRET;
        if (scratch) await removeControllerDir(scratch, 'dc-gate-', SECRET);
        // Каталог controller этого теста (свой хеш каталога состояния) — только
        // пустой: rmdir не снимает чужое.
        if (hx && /^hx-[0-9a-f]{12}-\d+$/.test(basename(hx)) && dirname(hx) === '/tmp')
          await rmdir(hx).catch(() => undefined);
        if (systemTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = systemTmp;
        // Удаляется только каталог, созданный этим тестом.
        for (const entry of await readdir(ownTmp))
          await chmod(join(ownTmp, entry), 0o700).catch(() => undefined);
        await rm(ownTmp, { recursive: true, force: true });
        await scheduler?.stop();
        store?.close();
        await rm(p.root, { recursive: true, force: true });
      }
    },
  );

/** Прогон одной задачи с одним gate и заданным окружением; возвращает её попытку. */
async function runWith(
  environment: {
    inherit: string[];
    values: Record<string, string>;
    secrets: Record<string, string>;
  },
  command: string[],
) {
  const p = await project();
  await writeFile(
    join(p.repo, 'ok.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('.reports', { recursive: true });\nwriteFileSync(process.env.DEVCONTOUR_REPORT_PATH, '<testsuite tests="1" failures="0"><testcase name="a test"/></testsuite>');\nconsole.log('a test passed');\n`,
  );
  await git(p.repo, 'init', '-q', '-b', 'main');
  await git(p.repo, 'add', '.');
  await git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'project');
  const config = withUnit({
    version: 1,
    name: 'Masked fields',
    repository: p.repo,
    mode: 'demo',
    concurrency: 1,
    maxAttempts: 1,
    resourceDatabase: join(p.root, 'resources.sqlite'),
    isolation: { mode: 'none' },
    environment,
    roles: { qa: { runtime: 'demo' } },
    reviewer: { runtime: 'demo' },
    gates: [
      {
        id: 'test',
        kind: 'test',
        command,
        timeoutMs: 20000,
        report: { type: 'junit', path: '.reports/junit.xml' },
      },
    ],
    protectedPaths: ['ok.mjs'],
  });
  const store = new Store(join(p.root, 'state.sqlite'));
  const h = new DevContour(store, config);
  const writer: AgentAdapter = {
    name: 'demo',
    async execute(r) {
      if (r.review) return adapters.demo.execute(r);
      // Demo-исполнитель создаёт артефакт, который проверяет demo-ревьюер:
      // без него попытка не дошла бы до ревью и интеграции.
      const result = await adapters.demo.execute(r);
      await writeFile(join(r.cwd, 'src/knap.mjs'), variants.correct);
      return result;
    },
  };
  const scheduler = new Scheduler(h, p.root, { ...adapters, demo: writer });
  await scheduler.init();
  const board = h.createBoard('Masked fields');
  const task = h.addTask(board.id, {
    title: 'Masked fields',
    description: 'Проверка служебных полей evidence.',
    role: 'qa',
    acceptance: ['a test'],
    writePaths: ['src/', 'deliverables/'],
  });
  h.approve(board.id);
  h.pause(false);
  await scheduler.drain();
  const run = store.read().runs.findLast((x) => x.taskId === task.id)!;
  return {
    run,
    task: store.read().tasks.find((t) => t.id === task.id)!,
    root: p.root,
    async close() {
      await scheduler.stop();
      store.close();
      await rm(p.root, { recursive: true, force: true });
    },
  };
}

test('A short secret masks diagnostics but never the service fields of evidence', async () => {
  // Секрет из одной буквы и наследуемое значение «test» совпадают с частью
  // SHA, фазы, id gate, пути и digest: маска их не трогает.
  process.env.DEVCONTOUR_TEST_SHORT_SECRET = 'a';
  process.env.DCX_TEST_INHERITED = 'test';
  const r = await runWith(
    {
      inherit: ['PATH', 'HOME', 'DCX_TEST_INHERITED'],
      values: {},
      secrets: { SHORT: 'DEVCONTOUR_TEST_SHORT_SECRET' },
    },
    ['node', 'ok.mjs'],
  );
  try {
    // Задача проходит весь путь: кандидат, ревью, интеграция и приёмка.
    assert.equal(r.task.status, 'done', r.task.failure);
    assert.ok(
      r.run.evidence.some((e) => e.kind === 'review'),
      'ревью записано',
    );
    assert.ok(
      r.run.evidence.some((e) => e.phase === 'integration'),
      'интеграция записана',
    );
    for (const e of r.run.evidence) {
      assert.match(e.sha, /^[0-9a-f]{40}$/, `${e.gate}: sha`);
      assert.ok(['candidate', 'integration'].includes(e.phase), `${e.gate}: phase`);
      assert.ok(['test', 'review'].includes(e.kind), `${e.gate}: kind`);
      assert.ok(['test', 'independent-review'].includes(e.gate), `gate ${e.gate}`);
      assert.match(e.digest, /^[0-9a-f]{64}$/, `${e.gate}: digest`);
      assert.ok(existsSync(e.log), `${e.gate}: лог по ссылке существует`);
      // Digest gate — от текста лога, digest ревью — от записи review.json.
      const text = await readFile(e.log, 'utf8');
      assert.equal(
        digest(e.kind === 'review' ? (JSON.parse(text) as unknown) : text),
        e.digest,
        `${e.gate}: digest соответствует сохранённому`,
      );
    }
    // Диагностика при этом замаскирована.
    const gate = r.run.evidence.find((e) => e.gate === 'test')!;
    assert.equal(gate.summary.includes('a'), false, gate.summary);
  } finally {
    delete process.env.DEVCONTOUR_TEST_SHORT_SECRET;
    delete process.env.DCX_TEST_INHERITED;
    await r.close();
  }
});

test('A missing secret does not unmask the secrets that are set', async () => {
  // Незаданный секрет — отказ окружения до запуска проверки (правило harness);
  // заданный секрет при этом не раскрывается ни в отказе, ни в записанных
  // данных контура: базе, логах и артефактах попытки.
  const known = 'known-secret-5512';
  process.env.DEVCONTOUR_TEST_KNOWN_SECRET = known;
  delete process.env.DEVCONTOUR_TEST_ABSENT_SECRET;
  const r = await runWith(
    {
      inherit: ['PATH', 'HOME'],
      values: {},
      secrets: {
        KNOWN: 'DEVCONTOUR_TEST_KNOWN_SECRET',
        ABSENT: 'DEVCONTOUR_TEST_ABSENT_SECRET',
      },
    },
    ['node', 'ok.mjs'],
  );
  try {
    assert.notEqual(r.task.status, 'done');
    assert.ok(r.run, 'попытка выдана');
    assert.equal(r.run.failureKind, 'environment', r.run.error);
    assert.match(r.run.error ?? '', /Не задан секрет окружения: DEVCONTOUR_TEST_ABSENT_SECRET/);
    assert.equal(
      r.run.evidence.some((e) => e.gate === 'test'),
      false,
      'проверка без окружения не запускалась',
    );
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? (d.name === '.git' ? [] : files(join(dir, d.name))) : [join(dir, d.name)],
      );
    for (const file of files(r.root))
      assert.equal(readFileSync(file).includes(known), false, 'секрет в ' + file);
  } finally {
    delete process.env.DEVCONTOUR_TEST_KNOWN_SECRET;
    await r.close();
  }
});
