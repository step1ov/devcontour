// Снятие удержания gate явным повтором оператора, когда сам повтор отклонён
// вопросом исполнителя: снятие сохраняется, а отказ — текст движка, который
// называет снятое удержание (и после отказа исчерпания со сбросом).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { gateDigest } from 'devcontour-harness';
import { controlled, inputDemos, inputFixture, untilQuestion } from './input-fixture.ts';
import { policyFromConfig } from '../src/harness/policy.ts';
import type { InputFixture } from './input-fixture.ts';
import type { Task } from '../src/core/model.ts';

after(() => inputDemos.close());

/** Задача с открытым вопросом исполнителя, удерживающая gate своего репозитория. */
async function heldQuestion(f: InputFixture, fields: Partial<Task> = {}) {
  const { taskId, boardId } = f.askingTask();
  await untilQuestion(f, boardId);
  const [r] = f.service.list({ taskId }).requests;
  assert.equal(f.service.show({ requestId: r.requestId }).lifecycle, 'pending');
  const current = () => f.store.read().tasks.find((x) => x.id === taskId)!;
  assert.equal(current().status, 'failed');
  const repo = policyFromConfig(f.h.config).repositories.find(
    (x) => x.id === current().repositoryId,
  )!;
  const gate = repo.gates[0];
  const hold = {
    repositoryId: repo.id,
    gate: gate.id,
    digest: gateDigest(gate),
    runId: current().activeRunId ?? 'run-held',
    at: new Date().toISOString(),
    cause: 'gate-definition' as const,
    tool: true as const,
  };
  f.store.change('test.held', (s) => {
    Object.assign(
      s.tasks.find((x) => x.id === taskId)!,
      { environmentHold: hold, ...fields },
    );
  });
  assert.ok(current().environmentHold);
  return { taskId, gate: gate.id, current };
}

const refusalOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as Error & { code?: string };
  }
  assert.fail('повтор не отклонён');
};

test('Снятие удержания оператором, затем отказ вопросом исполнителя: снятие сохранено, текст называет его', async () => {
  const f = await inputFixture(controlled());
  try {
    const { taskId, gate, current } = await heldQuestion(f);
    const error = refusalOf(() => f.h.retry(taskId, undefined, 'operator'));
    assert.equal(error.code, 'INPUT_REQUIRED');
    assert.match(error.message, new RegExp(`Удержание gate ${gate} снято`));
    assert.equal(current().environmentHold, undefined, 'снятие записано вопреки отказу');
    assert.equal(current().status, 'failed');
  } finally {
    await f.cleanup();
  }
});

test('Исчерпанная задача, сброс и открытый вопрос: сообщается первый отказ — со снятием', async () => {
  const f = await inputFixture(controlled());
  try {
    const { taskId, gate, current } = await heldQuestion(f, {
      attempt: f.h.config.maxAttempts,
    });
    const error = refusalOf(() => f.h.retry(taskId, { reason: 'tool installed' }, 'operator'));
    assert.equal(error.code, 'INPUT_REQUIRED');
    assert.match(error.message, new RegExp(`Удержание gate ${gate} снято`));
    assert.equal(current().environmentHold, undefined, 'снятие записано вопреки отказу');
    assert.equal(current().attempt, f.h.config.maxAttempts, 'сброса нет');
  } finally {
    await f.cleanup();
  }
});
