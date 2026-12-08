// Облегчённый режим harness (alpha.69+) в DevContour: явный `harnessMode`,
// прежние правила ответов ведущего и восстановления, неизменные digest
// утверждений, записи применимости по умолчанию у получателя и
// пространства локальных записей новых версий движка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  controlStateSchema,
  diagnosisActions,
  executionDigest,
  gateDigest,
  MAX_NEUTRAL_FAILURES,
  localSchemas,
  recoveryPolicyOf,
  workStateSchema,
  type RunResult,
} from 'devcontour-harness';
import { configSchema } from '../src/core/model.ts';
import { approvalPolicyDigest, HARNESS_MODE, policyFromConfig } from '../src/harness/policy.ts';
import { receiverDerivedChecks } from '../src/harness/host.ts';
import { receiptContext } from '../src/harness/receipt.ts';
import {
  controlOf,
  hostNamespace,
  putWork,
  setControl,
  workFields,
  workOf,
} from '../src/harness/projection.ts';
import { config, fixture, input } from './helpers.ts';
import { executionOf } from '../src/harness/execution.ts';
import { environmentCauseText, stalledRun } from '../src/core/work-status.ts';
import type { Run, Task } from '../src/core/model.ts';
import { quietActions, workTitles } from '../src/application/attention.ts';

const live = (approvalMode: 'agent' | 'operator') =>
  configSchema.parse({
    ...config(),
    mode: 'local',
    approvalMode,
    roles: { backend: { runtime: 'claude', writePaths: ['src'] } },
    reviewer: { runtime: 'codex', model: 'gpt-x' },
  });

test('Политика: явный облегчённый режим, поток works, восстановление — решение человека', () => {
  for (const mode of ['agent', 'operator'] as const) {
    const policy = policyFromConfig(live(mode));
    assert.equal(HARNESS_MODE, 'light');
    assert.equal(policy.harnessMode, 'light', mode);
    assert.equal('thinFlow' in policy, false, 'тонкого режима и solo в DevContour нет');
    assert.equal(policy.recovery?.mode, 'user', mode);
    // Без явного поля технические ответы ведущего (agent) вывели бы `lead`.
    const derived = recoveryPolicyOf({ ...policy, recovery: undefined });
    assert.equal(derived.mode, mode === 'agent' ? 'lead' : 'user');
    assert.equal(recoveryPolicyOf(policy).mode, 'user');
  }
});

test('Режим, восстановление и правило ответов не меняют digest исполнения и утверждения', () => {
  for (const mode of ['agent', 'operator'] as const) {
    const c = live(mode);
    const policy = policyFromConfig(c);
    const bare = { ...policy, harnessMode: undefined, recovery: undefined, inputPolicy: undefined };
    assert.equal(executionDigest(policy), executionDigest(bare), mode);
    // Утверждаемая часть DevContour — без надзорных полей: прежние
    // утверждения задач (`approvedPolicy`) остаются в силе.
    const digest = approvalPolicyDigest(c);
    assert.equal(
      approvalPolicyDigest({ ...c, inputPolicy: { threshold: 9, criticalPaths: [] } }),
      digest,
    );
  }
});

const SHA = (c: string) => c.repeat(40);
const derivedRecord = {
  id: 'ev-derived',
  kind: 'not-applicable',
  gate: 'unit',
  phase: 'candidate',
  sha: SHA('b'),
  passed: false,
  notApplicable: {
    gateDigest: 'd'.repeat(64),
    patterns: ['packages/a/**'],
    ranges: [{ from: SHA('a'), to: SHA('b') }],
    count: 1,
    files: ['packages/b/x.ts'],
    pathsDigest: 'e'.repeat(64),
    derived: { packages: ['a'] },
  },
};

test('Получатель: без записей применимости по умолчанию сверки нет; без SHA базы — отказ каждой записи', async () => {
  const f = fixture();
  try {
    const plain = { repositoryId: 'main', shas: { candidate: SHA('b') }, evidence: [] };
    assert.equal(await receiverDerivedChecks(f.h, plain as unknown as RunResult), undefined);
    const derived = {
      repositoryId: 'main',
      shas: { candidate: SHA('b') },
      evidence: [derivedRecord],
    };
    const checks = await receiverDerivedChecks(f.h, derived as unknown as RunResult);
    assert.ok(checks?.get('ev-derived'), 'запись без сверки не подтверждена');
    // Сбой Git (SHA, которых нет в репозитории) — тоже отказ записи с причиной.
    const missing = await receiverDerivedChecks(f.h, {
      ...derived,
      shas: { base: SHA('c'), candidate: SHA('b') },
    } as unknown as RunResult);
    assert.ok(missing?.get('ev-derived'));
  } finally {
    f.cleanup();
  }
});

test('Receipt засчитывает записи применимости по умолчанию на слово исполнителя; политика исполнения поля не получает', () => {
  const f = fixture();
  try {
    assert.equal('trustDerivedRecords' in policyFromConfig(f.h.config), false);
    const task = f.h.addTask(f.h.createBoard('Receipt').id, input('Task'));
    const context = receiptContext(f.h, task, [], () => undefined, {});
    assert.equal(context.policy.trustDerivedRecords, true);
  } finally {
    f.cleanup();
  }
});

test('Пространства локальных записей движка — все в хранилище DevContour; журнал ведущего harness не совпадает с заданиями ведущего', () => {
  const harness = Object.keys(localSchemas).filter((n) => n !== 'reproductions');
  assert.deepEqual(Object.keys(hostNamespace).sort(), harness.sort());
  assert.equal(hostNamespace['workflow-jobs'], 'lead');
  assert.equal(hostNamespace.lead, 'harness-lead');
  const spaces = Object.values(hostNamespace);
  assert.equal(new Set(spaces).size, spaces.length, 'каждому пространству — своё место');
});

test('Поля исполнения движка новых версий сохраняются в задаче и в управлении очередью', () => {
  const engine = Object.keys(workStateSchema.shape).filter(
    (k) => !['id', 'graphId', 'order'].includes(k),
  );
  assert.deepEqual(
    engine.filter((k) => !(workFields as readonly string[]).includes(k)),
    [],
    'каждое поле WorkState хранится задачей',
  );
  const f = fixture();
  try {
    const task = f.h.addTask(f.h.createBoard('Fields').id, input('Task'));
    f.store.change('test.fields', (s) => {
      const work = workOf(
        s,
        s.tasks.find((t) => t.id === task.id)!,
      );
      putWork(s, { ...work, providerUnreachable: 2 });
      setControl(s, { ...controlOf(s), paused: true, pauseReason: 'operator', pausedBy: 'lead' });
    });
    const s = f.store.read();
    assert.equal(
      workOf(
        s,
        s.tasks.find((t) => t.id === task.id)!,
      ).providerUnreachable,
      2,
    );
    assert.equal(controlOf(s).pausedBy, 'lead');
    assert.ok('pausedBy' in controlStateSchema.shape);
  } finally {
    f.cleanup();
  }
});

test('Причина отказа попытки: зависание alpha.79 (environment/stalled) — зависание; причины среды — словами справочника', () => {
  assert.equal(stalledRun({ failureKind: 'stalled' }), true, 'прежний класс');
  assert.equal(
    stalledRun({ failureKind: 'environment', diagnosed: { cause: 'stalled', counted: false } }),
    true,
  );
  assert.equal(
    stalledRun({
      failureKind: 'environment',
      diagnosed: { cause: 'provider-unreachable', counted: false },
    }),
    false,
  );
  for (const cause of [
    'writer-environment',
    'gate-environment',
    'merge-conflict',
    'provider-unreachable',
    'provider-incomplete',
    'toolchain',
    'gate-definition',
    'sandbox-process-list',
  ] as const)
    assert.ok(environmentCauseText({ diagnosed: { cause, counted: false } }), cause);
  assert.match(
    environmentCauseText({ diagnosed: { cause: 'provider-unreachable', counted: false } })!,
    /Провайдер модели недоступен/,
  );
  // Без события — причина без повтора из самой попытки.
  assert.ok(environmentCauseText({ environmentCause: 'gate-definition' }));
  for (const cause of ['none', 'other', 'stalled'] as const)
    assert.equal(environmentCauseText({ diagnosed: { cause, counted: false } }), undefined, cause);
  assert.equal(environmentCauseText({}), undefined);
});

test('Событие attempt.diagnosed записывает причину у попытки DevContour', () => {
  const f = fixture();
  try {
    const task = f.h.addTask(f.h.createBoard('Diagnosed').id, input('Task'));
    f.store.change('test.run', (s) => {
      s.runs.push({ id: 'run-1', taskId: task.id, status: 'failed' } as unknown as Run);
    });
    executionOf(f.h).store.transact('run.failed', (tx) =>
      tx.emit({
        type: 'attempt.diagnosed',
        workId: task.id,
        runId: 'run-1',
        payload: { failureKind: 'environment', cause: 'provider-unreachable', counted: false },
      }),
    );
    const run = f.store.read().runs.find((r) => r.id === 'run-1')!;
    assert.deepEqual(run.diagnosed, { cause: 'provider-unreachable', counted: false });
  } finally {
    f.cleanup();
  }
});

/**
 * Доска с упавшей задачей и ждущей второй; упавшая удерживает настоящий gate
 * политики (`test`, его digest): пока удержание действует, обе не выдаются.
 */
function heldBoard(tool = false) {
  const f = fixture();
  const board = f.h.createBoard('Held', '', 'main');
  for (const title of ['Held task', 'Waiting task']) f.h.addTask(board.id, input(title));
  f.h.approve(board.id);
  f.h.pause(false);
  const run = f.h.claim('test')!;
  f.h.fail(run.id, run.token, 'candidate/test: error', false, 'gate');
  const repo = policyFromConfig(f.h.config).repositories[0];
  const gate = repo.gates.find((g) => g.id === 'test')!;
  const hold = {
    repositoryId: repo.id,
    gate: gate.id,
    digest: gateDigest(gate),
    runId: run.id,
    at: new Date().toISOString(),
    cause: 'gate-definition' as const,
    ...(tool ? { tool: true as const } : {}),
  };
  const held = (fields: Partial<Task> = {}) =>
    f.store.change('test.held', (s) => {
      Object.assign(
        s.tasks.find((x) => x.id === run.taskId)!,
        { environmentHold: hold, ...fields },
      );
    });
  const current = () => f.store.read().tasks.find((x) => x.id === run.taskId)!;
  held();
  assert.equal(f.h.claim('test'), undefined, 'удержание настоящего gate держит выдачу');
  return { f, id: run.taskId, hold, held, current };
}

test('Удержание gate (environmentHold) снимает повтор ведущего агента: задачи снова выдаются', () => {
  const { f, id, current } = heldBoard();
  try {
    f.h.retry(id, undefined, 'host', { lead: true });
    assert.equal(current().environmentHold, undefined);
    assert.ok(f.h.claim('test'), 'после снятия gate снова выдаётся');
  } finally {
    f.cleanup();
  }
});

test('Повтор ведущего, отклонённый после снятия удержания, снятие сохраняет', () => {
  const { f, id, held, current } = heldBoard();
  try {
    held({ neutralFailures: MAX_NEUTRAL_FAILURES });
    assert.throws(
      () => f.h.retry(id, undefined, 'host', { lead: true }),
      (error: Error) => {
        assert.match(error.message, /Удержание gate test снято/);
        assert.match(error.message, new RegExp(`devcontour retry --task ${id} --reset`));
        assert.doesNotMatch(error.message, /harness retry/);
        return true;
      },
    );
    assert.equal(current().environmentHold, undefined, 'снятие записано вопреки отказу повтора');
    assert.equal(current().status, 'failed');
    // Сброс без удержания идёт прежним актёром и возвращает задачу в очередь.
    f.h.retry(id, { reason: 'gate fixed' }, 'host', { lead: true });
    assert.ok(f.h.claim('test'), 'после сброса задачи выдаются');
  } finally {
    f.cleanup();
  }
});

test('Явный повтор оператором задачи, удержавшей gate (GATE_TOOL_MISSING), снимает удержание', () => {
  const { f, id, current } = heldBoard(true);
  try {
    f.h.retry(id, undefined, 'operator');
    assert.equal(current().environmentHold, undefined);
    assert.ok(f.h.claim('test'), 'после снятия gate снова выдаётся');
  } finally {
    f.cleanup();
  }
});

test('Повтор оператора со сбросом исчерпанных попыток снимает удержание и сбрасывает попытки', () => {
  const { f, id, held, current } = heldBoard(true);
  try {
    held({ attempt: f.h.config.maxAttempts });
    const result = f.h.retry(id, { reason: 'tool installed' }, 'operator');
    assert.deepEqual(result, {
      taskId: id,
      reset: { spent: f.h.config.maxAttempts, reason: 'tool installed' },
    });
    assert.equal(current().environmentHold, undefined);
    assert.equal(current().attempt, 0);
  } finally {
    f.cleanup();
  }
});

test('Повтор оператором отменённой задачи с удержанием gate удержание не снимает', () => {
  const { f, id, hold, held, current } = heldBoard(true);
  try {
    held({ status: 'cancelled', cancelledBy: 'operator' });
    f.h.retry(id, undefined, 'operator');
    assert.deepEqual(current().environmentHold, hold, 'удержание осталось');
    assert.equal(f.h.claim('test'), undefined, 'gate по-прежнему удержан');
  } finally {
    f.cleanup();
  }
});

test('Повтор оператором задачи без удержания не снимает удержание другой задачи', () => {
  const { f, id, hold, current } = heldBoard(true);
  try {
    const other = f.store.read().tasks.find((t) => t.id !== id)!;
    f.store.change('test.other-failed', (s) => {
      Object.assign(
        s.tasks.find((x) => x.id === other.id)!,
        { status: 'failed', attempt: 1 },
      );
    });
    f.h.retry(other.id, undefined, 'operator');
    assert.equal(f.store.read().tasks.find((x) => x.id === other.id)!.environmentHold, undefined);
    assert.deepEqual(current().environmentHold, hold, 'удержание другой задачи осталось');
    assert.equal(f.h.claim('test'), undefined, 'gate по-прежнему удержан');
  } finally {
    f.cleanup();
  }
});

test('Сброс неисчерпанных попыток не выполняется, и ответ это говорит', () => {
  const f = fixture();
  try {
    const board = f.h.createBoard('Reset', '', 'main');
    f.h.addTask(board.id, input('Task'));
    f.h.approve(board.id);
    f.h.pause(false);
    const run = f.h.claim('test')!;
    f.h.fail(run.id, run.token, 'candidate/test: error', false, 'gate');
    const result = f.h.retry(run.taskId, { reason: 'try again' }, 'operator');
    assert.equal(result.reset, undefined);
    assert.match(String(result.note), /Сброс не выполнен: попытки не исчерпаны/);
    assert.equal(f.store.read().tasks.find((x) => x.id === run.taskId)!.attempt, 1);
  } finally {
    f.cleanup();
  }
});

test('Центр внимания: у каждого действия диагноза harness — заголовок карточки или тихое действие', () => {
  const missing = diagnosisActions.filter((a) => !quietActions.has(a) && !workTitles[a]);
  assert.deepEqual(missing, []);
  assert.equal(workTitles.diagnose('T'), 'Задача «T» ждёт разбора отказов');
});
