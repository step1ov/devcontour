import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Task } from '../src/core/model.ts';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Scheduler } from '../src/runner/scheduler.ts';
import { adapters, cliArguments, type AgentRequest } from '../src/runner/adapters.ts';
import { git, command } from '../src/runner/process.ts';
import { reapprove } from './helpers.ts';
import { acceptBoard } from '../src/runner/agent-control.ts';
import { ProjectMemory } from '../src/application/memory.ts';
import { runtimeFixture } from './runner-fixture.ts';

test('Writer and both reviewers use the same memory snapshot despite a later knowledge correction', async () => {
  const f = await runtimeFixture();
  let scheduler: Scheduler | undefined;
  try {
    const task = f.store.read().tasks.find((t) => t.status === 'ready')!;
    const memory = new ProjectMemory(f.h);
    const record = memory.retain({
      repositoryId: 'main',
      kind: 'fact',
      subject: task.id,
      text: task.title + ' OriginalMemoryMarker',
      sources: ['README.md'],
    });
    const prompts: string[] = [];
    scheduler = new Scheduler(f.h, f.root, {
      ...adapters,
      demo: {
        ...adapters.demo,
        execute: async (request) => {
          if (request.task.id === task.id) {
            prompts.push(request.prompt);
            if (!request.review)
              memory.retain({
                repositoryId: 'main',
                kind: 'fact',
                subject: task.id,
                text: task.title + ' CorrectedMemoryMarker',
                sources: ['README.md'],
                supersedes: [record.id],
              });
          }
          return adapters.demo.execute(request);
        },
      },
    });
    await scheduler.init();
    f.h.pause(false);
    await scheduler.drain();
    const run = f.store.read().runs.find((r) => r.taskId === task.id)!;
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(run.memory!.ids, [record.id]);
    // Облегчённый режим harness переносит ревью кандидата на интеграцию при
    // том же дереве (integrationReuse, alpha.71): у этой задачи фикстуры
    // дерево слияния равно дереву кандидата — второго ревью нет.
    const reusedReview = run.evidence.some((e) => e.phase === 'integration' && e.reusedEvidence);
    assert.equal(reusedReview, true, 'ревью кандидата перенесено на интеграцию');
    assert.equal(prompts.length, 2);
    assert.ok(
      prompts.every(
        (p) => p.includes('OriginalMemoryMarker') && !p.includes('CorrectedMemoryMarker'),
      ),
    );
  } finally {
    await scheduler?.stop();
    await f.cleanup();
  }
});
test('Real git pipeline integrates concurrent siblings and verifies every candidate and merged SHA', async () => {
  const f = await runtimeFixture();
  try {
    f.h.pause(false);
    await f.scheduler.drain();
    const state = f.store.read();
    assert.ok(
      state.tasks.every((t) => t.status === 'done'),
      JSON.stringify(state.tasks),
    );
    const current = await git(f.config.repository, 'rev-parse', f.scheduler.target);
    for (const r of state.runs) {
      assert.equal(r.status, 'succeeded');
      assert.equal(r.evidence.length, 4);
      assert.notEqual(r.candidateSha, r.integrationSha);
      await git(f.config.repository, 'merge-base', '--is-ancestor', r.integrationSha!, current);
    }
    assert.equal(await git(f.config.repository, 'branch', '--show-current'), 'main');
    assert.equal(await git(f.config.repository, 'status', '--porcelain'), '');
    const b = state.boards[1];
    const firstTaskId = b.revisions[0].taskIds[0];
    const originalSha = state.tasks.find((t) => t.id === firstTaskId)!.resultSha;
    const unrelated = await git(
      f.config.repository,
      'commit-tree',
      await git(f.config.repository, 'rev-parse', `${current}^{tree}`),
      '-m',
      'Unintegrated test result',
    );
    f.store.change('fixture.unintegrated', (s) => {
      s.tasks.find((t) => t.id === firstTaskId)!.resultSha = unrelated;
    });
    await assert.rejects(acceptBoard(f.h, b.id, 'codex'), /merge-base/);
    assert.equal(f.store.read().boards[1].revisions[0].status, 'active');
    f.store.change('fixture.restore', (s) => {
      s.tasks.find((t) => t.id === firstTaskId)!.resultSha = originalSha;
    });
    f.config.approvalMode = 'operator';
    assert.equal((await acceptBoard(f.h, b.id, 'codex')).status, 'awaiting-operator');
    assert.equal(f.store.read().boards[1].revisions[0].status, 'active');
    f.config.approvalMode = 'agent';
    assert.equal((await acceptBoard(f.h, b.id, 'codex')).status, 'accepted');
    assert.equal(f.store.read().boards[1].revisions[0].acceptance?.actor, 'agent');
    f.h.correct(
      b.id,
      [b.revisions[0].taskIds[0]],
      'Change the search contract and rerun integration',
    );
    f.h.approve(b.id);
    await f.scheduler.drain();
    assert.ok(f.store.read().tasks.every((t) => t.status === 'done'));
  } finally {
    await f.cleanup();
  }
});
test('A missing required tool fails closed and never advances integration ref', async () => {
  const f = await runtimeFixture();
  try {
    const before = await git(f.config.repository, 'rev-parse', f.scheduler.target);
    f.config.gates[0].command = ['devcontour-tool-that-does-not-exist'];
    reapprove(f.h);
    f.h.pause(false);
    await f.scheduler.drain();
    const failed = f.store.read().tasks.filter((t) => t.status === 'failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0].failure!, /ENOENT/);
    assert.equal(await git(f.config.repository, 'rev-parse', f.scheduler.target), before);
    assert.ok(
      f.store
        .read()
        .runs.at(-1)!
        .evidence.some((e) => !e.passed),
    );
  } finally {
    await f.cleanup();
  }
});
test('A reviewer refusal blocks publication', async () => {
  const f = await runtimeFixture();
  try {
    const rejected = {
      ...adapters,
      demo: {
        name: 'demo' as const,
        async execute(r: AgentRequest) {
          if (r.review)
            return {
              data: {
                approved: false,
                summary: 'Missing acceptance criterion',
                findings: [{ severity: 'blocking', message: 'No expected behaviour' }],
              },
              log: 'rejected',
              command: ['fixture-review'],
            };
          return adapters.demo.execute(r);
        },
      },
    };
    const scheduler = new Scheduler(f.h, f.root, rejected);
    const before = await git(f.config.repository, 'rev-parse', scheduler.target);
    f.h.pause(false);
    await scheduler.drain();
    assert.equal(
      f.store
        .read()
        .tasks.find((t) => t.status === 'failed')
        ?.failure?.includes('ревью'),
      true,
    );
    assert.equal(await git(f.config.repository, 'rev-parse', scheduler.target), before);
  } finally {
    await f.cleanup();
  }
});
test('A reviewer that creates an untracked file cannot approve an unchanged candidate', async () => {
  const f = await runtimeFixture();
  try {
    const priorRuns = new Set(f.store.read().runs.map((r) => r.id));
    const scheduler = new Scheduler(f.h, f.root, {
      ...adapters,
      demo: {
        ...adapters.demo,
        async execute(r: AgentRequest) {
          const result = await adapters.demo.execute(r);
          if (r.review) await writeFile(join(r.cwd, 'reviewer-created.txt'), 'unexpected write');
          return result;
        },
      },
    });
    const before = await git(f.config.repository, 'rev-parse', scheduler.target);
    f.h.pause(false);
    await scheduler.drain();
    assert.equal(await git(f.config.repository, 'rev-parse', scheduler.target), before);
    const reviews = f.store
      .read()
      .runs.filter((r) => !priorRuns.has(r.id))
      .flatMap((r) => r.evidence)
      .filter((e) => e.kind === 'review');
    assert.ok(reviews.length);
    assert.ok(reviews.every((e) => !e.passed));
    assert.ok(reviews.every((e) => e.inspection?.mode === 'diff-only'));
  } finally {
    await f.cleanup();
  }
});
test('Changes to gate policy files are rejected before commit', async () => {
  const f = await runtimeFixture();
  try {
    const modified = {
      ...adapters,
      demo: {
        name: 'demo' as const,
        async execute(r: AgentRequest) {
          const result = await adapters.demo.execute(r);
          if (!r.review) await writeFile(join(r.cwd, 'verify.mjs'), 'process.exit(0)');
          return result;
        },
      },
    };
    const scheduler = new Scheduler(f.h, f.root, modified);
    f.h.pause(false);
    await scheduler.drain();
    assert.match(f.store.read().tasks.find((t) => t.status === 'failed')!.failure!, /защищённые/);
  } finally {
    await f.cleanup();
  }
});
test('Тысячи посторонних файлов в кандидате не перечитывают состояние на каждый файл', async () => {
  // Порог — число файлов: чтение состояния на каждый изменённый файл дало бы
  // не меньше `files` чтений сверх обычных (около 230 на весь прогон, от
  // числа файлов не зависят). Объём сам по себе ничего не доказывает —
  // доказывает счётчик, поэтому файлов столько, чтобы порог был далеко над
  // обычным числом чтений.
  const files = 1000;
  const f = await runtimeFixture();
  try {
    let written = false;
    const junk = {
      ...adapters,
      demo: {
        name: 'demo' as const,
        async execute(r: AgentRequest) {
          const result = await adapters.demo.execute(r);
          if (!r.review && !written) {
            written = true;
            // Как хранилище пакетов, созданное установкой прямо в worktree.
            await mkdir(join(r.cwd, '.pnpm-store-fixture'), { recursive: true });
            for (let i = 0; i < files; i++)
              await writeFile(join(r.cwd, '.pnpm-store-fixture', `f${i}`), String(i));
          }
          return result;
        },
      },
    };
    // Считаются оба пути к состоянию: копия (`read`) и общий снимок (`view`),
    // через который его читают движок и такт очереди.
    const read = f.store.read.bind(f.store),
      view = f.store.view.bind(f.store);
    let reads = 0;
    f.store.read = () => {
      reads++;
      return read();
    };
    f.store.view = () => {
      reads++;
      return view();
    };
    const scheduler = new Scheduler(f.h, f.root, junk);
    f.h.pause(false);
    await scheduler.drain();
    f.store.read = read;
    f.store.view = view;
    assert.ok(reads < files, `состояние прочитано ${reads} раз`);
    // Все файлы прошли через проверку кандидата: они в принятой истории.
    const merged = await git(
      f.config.repository,
      'ls-tree',
      '-r',
      '--name-only',
      scheduler.target,
      '--',
      '.pnpm-store-fixture',
    );
    assert.equal(merged.split('\n').length, files);
    assert.ok(
      !f.store.read().runs.some((r) => r.status === 'expired'),
      'попытка завершилась своим исходом, а не истечением владения',
    );
  } finally {
    await f.cleanup();
  }
});
test('Crash after Git publication is reconciled from persisted evidence without running models again', async () => {
  const f = await runtimeFixture();
  try {
    f.h.pause(false);
    await f.scheduler.drain();
    const last = f.store.read().runs.at(-1)!;
    f.store.change('test.crash', (s) => {
      const run = s.runs.find((r) => r.id === last.id)!;
      run.status = 'active';
      run.leaseUntil = 0;
      const t = s.tasks.find((t) => t.id === run.taskId)!;
      t.status = 'integrating';
      t.activeRunId = run.id;
      t.resultSha = undefined;
      return null;
    });
    await f.scheduler.tick();
    const recovered = f.store.read().runs.find((r) => r.id === last.id)!;
    assert.equal(recovered.status, 'succeeded');
    assert.notEqual(recovered.token, last.token);
    assert.equal(f.store.read().runs.length, 7);
  } finally {
    await f.cleanup();
  }
});
test('CLI adapters use structured outputs, stdin prompts and restricted review permissions', () => {
  const r = { review: true, model: 'configured-model' } as AgentRequest;
  const codex = cliArguments('codex', r, 'schema.json', 'result.json');
  // Ревьюер codex пишет только во временный каталог: граница — профиль прав.
  const permissions = codex.find((a) => a.startsWith('permissions.devcontour='))!;
  assert.match(permissions, /":tmpdir"="write"/);
  assert.deepEqual(
    [...permissions.matchAll(/"([^"]+)"="write"/g)].map((m) => m[1]).filter((p) => p !== ':tmpdir'),
    [],
  );
  assert.ok(codex.includes('configured-model'));
  assert.equal(codex.at(-1), '-');
  const claude = cliArguments('claude', r, 'schema.json', 'result.json');
  assert.ok(claude.includes('dontAsk'));
  // Без профиля ревьюер только читает: право запускать проверки даётся явно,
  // а не подразумевается.
  assert.ok(claude.includes('Read,Glob,Grep'));
  assert.ok(claude.includes('Edit,Write,NotebookEdit,Bash'));
  assert.ok(!claude.includes('--dangerously-skip-permissions'));
  // Прогон не наследует конфигурацию оператора: чужой MCP-сервер, не сумевший
  // авторизоваться, убивал ревью — работа была сделана и проверена, а
  // результат терялся из-за сервера, к контуру отношения не имеющего.
  assert.ok(codex.includes('--ignore-user-config'));
  assert.ok(codex.includes('mcp_servers={}'));
  assert.ok(claude.includes('--strict-mcp-config'));
  assert.deepEqual(
    claude.slice(claude.indexOf('--setting-sources'), claude.indexOf('--setting-sources') + 2),
    ['--setting-sources', ''],
  );
});
test('Уровень рассуждения передаётся codex как model_reasoning_effort', () => {
  const argv = (effort?: string) =>
    cliArguments(
      'codex',
      {
        review: false,
        prompt: 'p',
        cwd: '/tmp',
        artifactDir: '/tmp',
        task: {} as Task,
        model: 'gpt-6-astra',
        effort,
        signal: new AbortController().signal,
        timeoutMs: 1000,
      },
      '/tmp/schema.json',
      '/tmp/result.json',
    ).join(' ');
  assert.match(argv('low'), /--model gpt-6-astra/);
  assert.match(argv('low'), /model_reasoning_effort="low"/);
  assert.doesNotMatch(argv(), /model_reasoning_effort/);
});
test('Process timeout interrupts actual child processes', async () => {
  const r = await command([process.execPath, '-e', 'setInterval(()=>{},1000)'], process.cwd(), {
    timeoutMs: 80,
  });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});
