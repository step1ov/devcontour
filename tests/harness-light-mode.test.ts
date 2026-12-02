// Облегчённый режим harness (alpha.69+) в DevContour: явный `harnessMode`,
// прежние правила ответов ведущего и восстановления, неизменные digest
// утверждений, записи применимости по умолчанию у получателя и
// пространства локальных записей новых версий движка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  executionDigest,
  localSchemas,
  recoveryPolicyOf,
  type RunResult,
} from 'devcontour-harness';
import { configSchema } from '../src/core/model.ts';
import { approvalPolicyDigest, HARNESS_MODE, policyFromConfig } from '../src/harness/policy.ts';
import { receiverDerivedChecks } from '../src/harness/host.ts';
import { receiptContext } from '../src/harness/receipt.ts';
import { hostNamespace } from '../src/harness/projection.ts';
import { config, fixture, input } from './helpers.ts';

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
