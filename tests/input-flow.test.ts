// Вопрос исполнителя (H02) в DevContour: wire-схема, demo-вопрос, ответ,
// снимок с ответом, ревью, применение и доставка — без вызова моделей.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { implementationOutputSchema } from 'devcontour-harness';
import { controlled, inputDemos, inputFixture, prepared, untilQuestion } from './input-fixture.ts';
import { fixture, input } from './helpers.ts';
import { blockers, readyTasks } from '../src/core/graph.ts';
import { Scheduler } from '../src/runner/scheduler.ts';
import {
  adapters,
  type AgentAdapter,
  cliArguments,
  implementationResult,
  implementationSchema,
} from '../src/runner/adapters.ts';
import { InputService, inputHolds } from '../src/application/input.ts';
import { executionOf } from '../src/harness/execution.ts';
import { technicalReviewer } from '../src/harness/policy.ts';
import { repositories } from '../src/core/repositories.ts';
import { panelSummary, panelTask } from '../src/application/panel.ts';
import { attemptInputNote } from '../src/core/input-labels.ts';
import { AttentionService } from '../src/application/attention.ts';
import { devcontourHandoff } from '../src/application/handoff.ts';
import type { Run } from '../src/core/model.ts';

after(() => inputDemos.close());

test('The writer wire schema carries the harness question and assumptions exactly', () => {
  const ours = implementationSchema as unknown as typeof implementationOutputSchema;
  assert.deepEqual(ours.required, implementationOutputSchema.required);
  assert.deepEqual(
    Object.keys(ours.properties).sort(),
    Object.keys(implementationOutputSchema.properties).sort(),
  );
  assert.deepEqual(
    ours.properties.inputRequest,
    implementationOutputSchema.properties.inputRequest,
  );
  assert.deepEqual(ours.properties.assumptions, implementationOutputSchema.properties.assumptions);
  // CLI runtime получает именно эту схему.
  const request = {
    cwd: '/tmp/x',
    artifactDir: '/tmp/x',
    prompt: 'p',
    review: false,
    task: {} as never,
    signal: new AbortController().signal,
    timeoutMs: 1000,
  };
  const argv = cliArguments('claude', request, '/tmp/x/schema.json', '/tmp/x/result.json');
  assert.deepEqual(
    JSON.parse(argv[argv.indexOf('--json-schema') + 1]),
    JSON.parse(JSON.stringify(implementationSchema)),
  );
  // Разбор ответа хоста пропускает вопрос и решения к controller.
  const parsed = implementationResult.parse({
    completed: false,
    summary: 's',
    discoveries: [],
    inputRequest: { question: 'q' },
    assumptions: [{ question: 'a' }],
  });
  assert.deepEqual(parsed.inputRequest, { question: 'q' });
  assert.equal(parsed.assumptions?.length, 1);
});

test('Training mode: the answer review is the demo fixture review; codex and claude are never called', async () => {
  const called: string[] = [];
  const refuse = (name: 'codex' | 'claude'): AgentAdapter => ({
    name,
    execute: () => {
      called.push(name);
      return Promise.reject(new Error(`${name} must not be called in training mode`));
    },
  });
  const f = await inputFixture({ ...adapters, codex: refuse('codex'), claude: refuse('claude') });
  try {
    assert.equal(f.h.config.mode, 'demo');
    assert.equal(technicalReviewer(f.h.config, 'plan', 'codex')?.runtime, 'demo');
    const { taskId, boardId } = f.askingTask();
    await untilQuestion(f, boardId);
    const [request] = f.service.list({ taskId }).requests;
    const ready = await prepared(f, request.requestId);
    assert.deepEqual(called, []);
    assert.equal(ready.review.approved, true);
    assert.match(ready.review.summary, /не AI-review/);
  } finally {
    await f.cleanup();
  }
});

test('The demo [demo:ask] writer is a marked fixture and stops the attempt with needs-input', async () => {
  const f = await inputFixture();
  try {
    const { taskId, boardId } = f.askingTask();
    f.h.approve(boardId);
    f.h.pause(false);
    await f.scheduler.drain();
    const task = f.store.read().tasks.find((t) => t.id === taskId)!;
    assert.equal(task.status, 'failed');
    assert.equal(task.failureKind, 'needs-input');
    const run = f.store.read().runs.findLast((r) => r.taskId === taskId)!;
    assert.deepEqual(run.inputPolicy, { threshold: 7, criticalPaths: [] });
    const { engine } = executionOf(f.h);
    const [request] = engine.inputRequests({ workId: taskId });
    assert.equal(request.lifecycle, 'pending');
    assert.equal(request.kind, 'question');
    assert.match(request.question.question, /^Demo fixture:/);
    // Повтора без ответа нет: задача держится вопросом.
    await f.scheduler.drain();
    assert.equal(f.store.read().runs.filter((r) => r.taskId === taskId).length, 1);
    // Fixture-маркер виден в журнале вызова: это не вопрос модели.
    const reply = await adapters.demo.execute({
      cwd: f.root,
      artifactDir: f.root,
      prompt: 'no answer yet',
      review: false,
      task,
      signal: new AbortController().signal,
      timeoutMs: 1000,
    });
    assert.match(reply.log, /fixture/i);
    assert.deepEqual(reply.command, ['internal:demo-writer-ask']);
    // Ревью ответа на вопрос у demo — детерминированное одобрение, не модель;
    // ревью плана доски этим путём не одобряется.
    const reviewOf = (subject: string) =>
      adapters.demo.execute({
        cwd: f.root,
        artifactDir: f.root,
        prompt: `Subject: plan ${subject}, digest x, round 1. Author: codex.`,
        review: true,
        task: {} as typeof task,
        signal: new AbortController().signal,
        timeoutMs: 1000,
      });
    const review = await reviewOf('input-IR-' + '0'.repeat(24));
    assert.equal((review.data as { approved: boolean }).approved, true);
    assert.deepEqual(review.command, ['internal:demo-input-review']);
    await assert.rejects(reviewOf('B-board'));
  } finally {
    await f.cleanup();
  }
});

for (const storage of ['central', 'component'] as const)
  test(`Answer → snapshot → review → target → apply (${storage} storage): the next attempt pins the snapshot and the answer is delivered`, async () => {
    const f = await inputFixture(adapters, { storage });
    const prompts: string[] = [];
    const runtimes = controlled({ prompts });
    try {
      const { taskId, boardId } = f.askingTask();
      f.h.approve(boardId);
      f.h.pause(false);
      const scheduler = new Scheduler(f.h, f.root, runtimes);
      await scheduler.init();
      await scheduler.drain();
      const service = new InputService(f.h, f.root, runtimes);
      const [listed] = service.list({ taskId }).requests;
      assert.equal(listed.state, 'awaiting-answer');
      assert.equal(
        listed.actor,
        'lead',
        'вопрос без минимумов в режиме agent ведущий может ответить',
      );
      const answered = service.answer(
        {
          requestId: listed.requestId,
          text: 'Use JSON as now.',
          optionId: 'json',
          expectedVersion: 1,
        },
        'operator',
      );
      assert.equal(answered.revision, 1);
      assert.equal(service.list({ taskId }).requests[0].state, 'answer-saved');
      const context = await service.context({ requestId: listed.requestId });
      // Повтор — тот же снимок.
      assert.equal(
        (await service.context({ requestId: listed.requestId })).contextDigest,
        context.contextDigest,
      );
      // Применение без ревью отказывает до активации.
      const early = service.target({
        requestId: listed.requestId,
        contextDigest: context.contextDigest,
      });
      assert.ok(
        early.problems.some((p) => /input_review/.test(p)),
        JSON.stringify(early.problems),
      );
      const review = await service.review({
        requestId: listed.requestId,
        contextDigest: context.contextDigest,
        authorRuntime: 'codex',
      });
      assert.equal(review.approved, true);
      assert.equal(service.list({ taskId }).requests[0].state, 'ready-to-apply');
      const target = service.target({
        requestId: listed.requestId,
        contextDigest: context.contextDigest,
      });
      assert.deepEqual(target.problems, []);
      const apply = {
        requestId: listed.requestId,
        answerDigest: answered.answerDigest,
        expectedVersion: target.version,
        contextDigest: context.contextDigest,
        targetDigest: target.targetDigest!,
      };
      const applied = service.apply(apply, 'lead');
      assert.equal(applied.applied, true);
      // Повтор применения — без второй попытки и без изменений.
      assert.equal(service.apply(apply, 'lead').changed, false);
      const task = f.store.read().tasks.find((t) => t.id === taskId)!;
      assert.equal(task.status, 'ready');
      assert.equal(task.inputContext?.digest, context.contextDigest);
      assert.equal(service.list({ taskId }).requests[0].state, 'applied-awaiting-claim');
      prompts.length = 0;
      await scheduler.drain();
      await scheduler.stop();
      const done = f.store.read().tasks.find((t) => t.id === taskId)!;
      assert.equal(done.status, 'done', done.failure);
      const run = f.store.read().runs.findLast((r) => r.taskId === taskId)!;
      assert.equal(run.pinned?.contextDigest, context.contextDigest);
      assert.equal(run.input?.requestId, listed.requestId);
      // Writer и reviewer видели файл ответа. Облегчённый режим harness
      // переносит ревью кандидата на интеграцию при том же дереве
      // (integrationReuse, alpha.71): одна задача, база не двигалась — дерево
      // слияния равно дереву кандидата, вызов ревью один.
      const marker = `### input/${listed.requestId}.md`;
      assert.ok(prompts.filter((p) => p.startsWith('writer:')).every((p) => p.includes(marker)));
      const reviews = prompts.filter((p) => p.startsWith('review:'));
      const reused = run.evidence.some((e) => e.phase === 'integration' && e.reusedEvidence);
      assert.equal(reused, true, 'ревью кандидата перенесено на интеграцию');
      assert.equal(reviews.length, 1);
      assert.ok(reviews.every((p) => p.includes(marker)));
      const [after] = service.list({ taskId }).requests;
      assert.equal(after.state, 'delivered');
      assert.equal(after.lifecycle, 'applied');
      // Запрос хранится у владельца задачи: в компонентном хранении — в базе
      // репозитория, центральная база его не содержит.
      const requests = (file: string) => {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          return db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_workflow'")
            .get()
            ? (
                db
                  .prepare(
                    "SELECT count(*) AS n FROM local_workflow WHERE namespace='input-requests'",
                  )
                  .get() as { n: number }
              ).n
            : 0;
        } finally {
          db.close();
        }
      };
      const [repo] = repositories(f.h.config);
      const component = join(repo.path, '.devcontour-local', 'state.sqlite');
      assert.deepEqual(
        [requests(join(f.root, 'state.sqlite')), existsSync(component) ? requests(component) : 0],
        storage === 'component' ? [0, 1] : [1, 0],
      );
    } finally {
      await f.cleanup();
    }
  });

test('A question on the last attempt gives the attempt back: the answer applies without reset', async () => {
  const f = await inputFixture(controlled(), { edit: (raw) => (raw.maxAttempts = 1) });
  try {
    assert.equal(f.h.config.maxAttempts, 1);
    const { taskId, boardId } = f.askingTask();
    await untilQuestion(f, boardId);
    const stopped = f.store.read().tasks.find((t) => t.id === taskId)!;
    assert.equal(stopped.failureKind, 'needs-input');
    assert.equal(stopped.attempt, 0, 'остановка вопросом попытку не тратит');
    const [request] = f.service.list({ taskId }).requests;
    const ready = await prepared(f, request.requestId);
    assert.deepEqual(ready.target.problems, []);
    // Без reset: единственная попытка предела не потрачена вопросом.
    const applied = f.service.apply(ready.apply, 'lead');
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(f.store.read().tasks.find((t) => t.id === taskId)!.status, 'ready');
    await f.scheduler.drain();
    const done = f.store.read().tasks.find((t) => t.id === taskId)!;
    assert.equal(done.status, 'done', done.failure);
    assert.equal(done.attempt, 1);
    // Остановка и продолжение идут с одним номером бюджета; панель их различает.
    const runs = f.store.read().runs.filter((r) => r.taskId === taskId);
    assert.deepEqual(
      runs.map((r) => r.attempt),
      [1, 1],
    );
    const shown = (panelTask(f.h, taskId, {}).runs.items as Run[]).toReversed();
    assert.deepEqual(shown.map(attemptInputNote), [
      'остановлена вопросом исполнителя',
      'продолжение после ответа на вопрос',
    ]);
    // Строка живой работы (сводка) несёт ту же отметку продолжения.
    const line = (
      panelSummary(f.h, f.root, { board: boardId }) as unknown as {
        runs: { id: string; input?: { requestId: string } }[];
      }
    ).runs.find((r) => r.id === runs[1].id);
    assert.ok(line, 'попытка-продолжение в сводке доски');
    assert.deepEqual(line?.input, { requestId: request.requestId });
  } finally {
    await f.cleanup();
  }
});

test('A writer that asks again and again ends with exhausted attempts, not an endless answer loop', async () => {
  const f = await inputFixture(controlled({ alwaysAsk: true }), {
    edit: (raw) => (raw.maxAttempts = 2),
  });
  try {
    const { taskId, boardId } = f.askingTask();
    await untilQuestion(f, boardId);
    const seen: { attempt: number; runs: number }[] = [];
    let refused: unknown;
    // Ведущий отвечает и применяет в режиме agent, как модель: предел
    // остановок вопросом, а не бюджет, обязан закончить цикл.
    for (let round = 0; round < 10 && !refused; round++) {
      const task = f.store.read().tasks.find((t) => t.id === taskId)!;
      assert.equal(task.failureKind, 'needs-input');
      seen.push({
        attempt: task.attempt,
        runs: f.store.read().runs.filter((r) => r.taskId === taskId).length,
      });
      const request = f.service
        .list({ taskId })
        .requests.find((r) => r.state === 'awaiting-answer')!;
      const ready = await prepared(f, request.requestId, 'lead');
      const applied = f.service.apply(ready.apply, 'lead');
      if (!applied.applied) refused = applied;
      else await f.scheduler.drain();
    }
    // Две остановки (maxAttempts) возвращают попытку, следующие две засчитаны.
    assert.deepEqual(seen, [
      { attempt: 0, runs: 1 },
      { attempt: 0, runs: 2 },
      { attempt: 1, runs: 3 },
      { attempt: 2, runs: 4 },
    ]);
    assert.match(JSON.stringify(refused), /ATTEMPTS_EXHAUSTED/);
    const task = f.store.read().tasks.find((t) => t.id === taskId)!;
    assert.equal(task.status, 'failed');
    assert.equal(task.attempt, 2);

    // Засчитанные остановки — те же, что у движка (`attempt.diagnosed`):
    // «Ход попыток» называет их, а не показывает бесплатными.
    const own = f.store.read().runs.filter((r) => r.taskId === taskId);
    const diagnosed = executionOf(f.h)
      .store.events(0, 500)
      .flatMap((e) =>
        e.type === 'attempt.diagnosed' && own.some((r) => r.id === e.runId)
          ? [[e.runId, e.payload.counted]]
          : [],
      );
    assert.deepEqual(
      diagnosed,
      own.map((r, i) => [r.id, i >= 2]),
    );
    const timeline = (
      panelTask(f.h, taskId, {}).runs.items as unknown as (Run & { counted?: boolean })[]
    ).map((r) => attemptInputNote(r));
    // Новые сначала; каждое продолжение снова остановлено вопросом.
    assert.deepEqual(timeline, [
      'продолжение после ответа на вопрос · снова остановлена вопросом · засчитана: предел вопросов исчерпан',
      'продолжение после ответа на вопрос · снова остановлена вопросом · засчитана: предел вопросов исчерпан',
      'продолжение после ответа на вопрос · снова остановлена вопросом',
      'остановлена вопросом исполнителя',
    ]);
    // Отказ применения объясняет, что попытки съели вопросы, и что делать.
    const blocker = (refused as { blocker: { code: string; message: string } }).blocker;
    assert.equal(blocker.code, 'ATTEMPTS_EXHAUSTED');
    assert.match(blocker.message, /остановилась вопросом 4 раз\(а\)/);
    assert.match(blocker.message, /сверх них \(2\) засчитаны в попытки/);
    assert.match(blocker.message, /со сбросом попыток/);
    // Сводка запроса, карточка центра внимания и шаг ведущего называют повтор.
    const open = f.service
      .list({ taskId })
      .requests.find((r) => !['cancelled', 'superseded', 'delivered'].includes(r.state))!;
    assert.deepEqual(open.questionStops, { count: 4, limit: 2, exhausted: true });
    const card = (await new AttentionService(f.store, f.h, { root: f.root }).active()).items.find(
      (c) => c.sourceKey === 'input:' + open.requestId,
    );
    assert.ok(card, 'карточка вопроса в центре внимания');
    assert.match(
      card.reason,
      /^Исполнитель останавливался вопросом по этой задаче 4 раз\(а\); без расхода попыток — только первые 2/,
    );
    const step = devcontourHandoff(f.h).host.next;
    assert.equal(step?.input?.taskId, taskId, JSON.stringify(step));
    assert.match(step?.detail ?? '', /stopped with a writer question 4 times/);
    assert.match(step?.detail ?? '', /ATTEMPTS_EXHAUSTED until it is applied with reset/);
  } finally {
    await f.cleanup();
  }
});

test('Counted question stops follow the engine verdict at stop time, not a maxAttempts changed later', async () => {
  const f = await inputFixture(controlled({ alwaysAsk: true }), {
    edit: (raw) => (raw.maxAttempts = 3),
  });
  try {
    const { taskId, boardId } = f.askingTask();
    await untilQuestion(f, boardId);
    // Ответ ведущего и новая попытка — она снова останавливается вопросом.
    const again = async () => {
      const request = f.service
        .list({ taskId })
        .requests.find((r) => r.state === 'awaiting-answer')!;
      const ready = await prepared(f, request.requestId, 'lead');
      const applied = f.service.apply(ready.apply, 'lead');
      assert.ok(applied.applied, JSON.stringify(applied));
      await f.scheduler.drain();
    };
    await again();
    const diagnosed = () => {
      const own = f.store.read().runs.filter((r) => r.taskId === taskId);
      return executionOf(f.h)
        .store.events(0, 500)
        .flatMap((e) =>
          e.type === 'attempt.diagnosed' && own.some((r) => r.id === e.runId)
            ? [e.payload.counted]
            : [],
        );
    };
    const marks = () =>
      (panelTask(f.h, taskId, {}).runs.items as unknown as { counted?: boolean }[])
        .map((r) => r.counted ?? false)
        .reverse();
    // Две остановки при пределе 3 — обе вернули попытку.
    assert.deepEqual(diagnosed(), [false, false]);
    // Предел снижен до 1 после них: прежний вывод по текущему пределу
    // пометил бы вторую засчитанной, хотя движок её вернул.
    f.h.config.maxAttempts = 1;
    assert.deepEqual(marks(), [false, false]);
    // Третья остановка — уже при пределе 1: движок её засчитал.
    await again();
    assert.deepEqual(diagnosed(), [false, false, true]);
    assert.deepEqual(marks(), [false, false, true]);
    // Предел поднят до 5: засчитанная остановка остаётся засчитанной.
    f.h.config.maxAttempts = 5;
    assert.deepEqual(marks(), [false, false, true]);
    // Сводка запроса считает вперёд по текущему пределу.
    const open = f.service.list({ taskId }).requests.find((r) => r.state === 'awaiting-answer')!;
    assert.deepEqual(open.questionStops, { count: 3, limit: 5, exhausted: false });
  } finally {
    await f.cleanup();
  }
});

test('reopen keeps the open question; after re-approval of the same spec the answer applies as usual', async () => {
  const runtimes = controlled();
  const f = await inputFixture(runtimes);
  try {
    const { taskId, boardId } = f.askingTask();
    await untilQuestion(f, boardId);
    const [request] = f.service.list({ taskId }).requests;
    assert.deepEqual([...inputHolds(f.h)], [[taskId, request.requestId]]);
    const state = f.store.read();
    assert.deepEqual(
      blockers(
        state.tasks.find((t) => t.id === taskId)!,
        state,
        inputHolds(f.h),
      ),
      ['input:' + request.requestId],
    );
    f.h.pause(true);
    f.h.reopen(taskId, 'The question shows the spec needs a second look');
    assert.equal(f.store.read().tasks.find((t) => t.id === taskId)!.status, 'draft');
    // Вопрос не снят: снятый вопрос при той же постановке нельзя ни применить,
    // ни перенести (исходная остановка держится) — ответ был бы потерян.
    assert.equal(f.service.show({ requestId: request.requestId }).lifecycle, 'pending');
    f.h.approve(boardId, [taskId]);
    assert.equal(
      readyTasks(f.store.read(), inputHolds(f.h)).some((t) => t.id === taskId),
      false,
    );
    const p = await prepared(f, request.requestId, 'lead');
    assert.deepEqual(p.target.problems, []);
    assert.equal(f.service.apply(p.apply, 'lead').applied, true);
    f.h.pause(false);
    await f.scheduler.drain();
    assert.equal(f.store.read().tasks.find((t) => t.id === taskId)!.status, 'done');
    assert.equal(f.service.show({ requestId: request.requestId }).state, 'delivered');
  } finally {
    await f.cleanup();
  }
});

test('readyTasks and blockers leave out a ready task held by a question', () => {
  const f = fixture();
  try {
    const board = f.h.createBoard('Board');
    const a = f.h.addTask(board.id, input('Held task')).id;
    const b = f.h.addTask(board.id, input('Free task')).id;
    f.h.approve(board.id);
    const state = f.store.read();
    const holds = new Map([[a, 'IR-' + '0'.repeat(24)]]);
    assert.deepEqual(
      readyTasks(state).map((t) => t.id),
      [a, b],
    );
    assert.deepEqual(
      readyTasks(state, holds).map((t) => t.id),
      [b],
    );
    assert.deepEqual(
      blockers(
        state.tasks.find((t) => t.id === a)!,
        state,
        holds,
      ),
      ['input:IR-' + '0'.repeat(24)],
    );
  } finally {
    f.cleanup();
  }
});
