// Вопросы исполнителя (H02) в DevContour: одна служба за агентскими
// операциями, CLI и маршрутами панели. Правила запроса (версии, ответы,
// применение, перенос) — движок harness; здесь — кто вправе действовать,
// снимок контекста с ответом, раунд его ревью и проекции без текста.
//
// Шов обсуждения (D02): ответ может нести `messageRef` — ID сообщения
// обсуждения, а снимок — выбранные сообщения (`messages`). Канонический
// текст ответа живёт один раз — в запросе harness.
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import {
  HarnessError,
  INPUT_LIMITS,
  WORKSPACE_OWNER,
  blocksWork,
  contextDigest,
  contextIssues,
  forOperator,
  impactOf,
  inputContextSource,
  inputManifestOf,
  inputSourceId,
  latestAnswer,
  linksAnswer,
  technicalReview,
  withInput,
  type ContextSnapshot,
  type ExecutionView,
  type InputMessageRef,
  type InputQuestion,
  type InputRequest,
  type ReviewRecord,
} from 'devcontour-harness';
import { DomainError, type Contract, type Task } from '../core/model.ts';
import { hrefs } from './panel-links.ts';
import { hintLocaleOf, reviewLanguageInstructions, type CarryOrder } from './hint-messages.ts';
import type { DevContour } from '../core/service.ts';
import { executionOf, reviewExecutionOf, toDomain } from '../harness/execution.ts';
import { devcontourContextSource, pinnedSnapshot, taskPacks } from '../harness/host.ts';
import {
  activeInputContext,
  inputReviewDigest,
  inputReviewRounds,
  inputReviewSubject,
} from '../harness/input-host.ts';
import { runtimeAdapters } from '../harness/adapters.ts';
import { LEAD_ANSWERS, leadDecides } from '../harness/policy.ts';
import {
  clearReviewDecisions,
  escalationRefusal,
  pendingReviewDecisions,
} from '../core/review-decisions.ts';
import { boardOf, UNASSIGNED_GRAPH } from '../harness/projection.ts';
import { adapters, type AgentAdapter } from '../runner/adapters.ts';
import { checkoutRoots } from '../runner/checkout-root.ts';
import { DiscussionService } from './discussion.ts';
import { questionStops, REPEATED_QUESTION_STOPS } from '../core/input-labels.ts';
import { outsideRoleScope, roleScopeAdvice } from '../core/workflow.ts';
import { roleBinding } from '../core/repositories.ts';
import { taskOwner } from '../core/sync-state.ts';
import { resumeOf, type ResumeView } from './input-resume.ts';
import {
  orderContentDigest,
  reboundAt,
  reboundByOperation,
  reboundOf,
  waitingOperation,
  sameChain,
  type ContractChangeTrace,
} from './input-rebound.ts';
import { repositories } from '../core/repositories.ts';
import { specDigest } from '../core/task-digest.ts';
import { orderRedactions } from '../core/service.ts';
import type { ContractChange } from '../runner/contract-change.ts';
import { CONTRACT_CHANGE_RULE, routeRules } from './input-route.ts';

export { CONTRACT_CHANGE_RULE, routeRules };

/**
 * Маршрут отклонённого ответа к изменению контракта (F82): ответ принят как
 * выбор, контракт меняет ведущий операцией contract-change, после
 * перепривязки тот же ответ проходит ревью снова — оператор не отвечает
 * заново. `operation` — операция по задаче или контракту, начатая после
 * раунда; `waiting` — задача уже перепривязана (или в черновике) и ждёт
 * завершения операции и утверждения.
 */
export interface ContractRoute {
  round: number;
  contracts: { id: string; title: string; source: string | null }[];
  operation?: { id: string; status: ContractChange['status'] };
  waiting?: true;
  /** Кто дал ответ: ответ оператора после перепривязки проверяет проход сервера. */
  answeredBy: 'operator' | 'lead' | 'host';
}

/** Запись операции изменения контракта с предложением (поиск операции маршрута). */
type RouteOperation = ContractChangeTrace & Partial<Pick<ContractChange, 'proposal' | 'owner'>>;

/** Контракты маршрута словами записи: ID, название и файл. */
const routeContracts = (ids: readonly string[], contracts: readonly Contract[]) =>
  ids.map((id) => {
    const c = contracts.find((x) => x.id === id);
    return { id, title: c?.title ?? id, source: c?.source ?? null };
  });

/** Причина отказа применения, пока ответу нужна поправка контракта (F82). */
const routeProblem = (operation?: { id: string; status: string }) =>
  (operation ? `изменение контракта ${operation.id} не доведено (${operation.status}): ` : '') +
  'ответу нужна поправка закреплённого контракта, применить его к прежней редакции нельзя — ведущий проводит contract-change, иначе оператор исправляет ответ или снимает вопрос';

/** Операции, после которых маршрут contract-change не держится: вопрос снова решает оператор. */
const ROUTE_FAILED = new Set<ContractChange['status']>(['abandoned', 'stale']);

/**
 * Начало причины движка «работа уже не в исходной остановке» (`proposeTarget`).
 * Её снимает только перепривязка контракта, которую DevContour проверил сам
 * (`originOf` → `rebound`): другой текст движка оставляет причину как есть.
 */
const ORIGIN_PROBLEM = 'работа уже не в исходной остановке';

/**
 * Отклонённый ответ на вопрос о контракте (`affects: contract`): находка
 * ревью «ответ меняет контракт» снимается не исправлением ответа, а
 * изменением контракта — после него тот же ответ проходит цепочку и
 * применяется к новой редакции (F39).
 */
const contractRoute = (request: InputRequest) =>
  request.question.affects.includes('contract')
    ? '; when the findings say the answer needs an amendment of a registered contract, the lead runs contract-change first (the task is rebound to the new revision and approved again), then the same answer passes input_context, input_review, input_target and input_apply'
    : '';

/** Причина замены, которой применение переносит ответ после перепривязки контракта (F39). */
const ROUTE_CARRY_REASON =
  'Постановку задачи правили в операции contract-change маршрута ответа (F85): тот же ответ одобрен ревью на новой постановке и переносится в неё';
const REBOUND_REASON =
  'Постановка задачи изменилась только перепривязкой контракта к новой редакции (contract-change): проверенный ответ переносится в новую редакцию';

/**
 * Исходная остановка вопроса: `holds` — постановка та же; `rebound` —
 * изменилась только перепривязкой контрактов к их новым редакциям, задача
 * снова утверждена и на попытке вопроса (у вопроса с минимумами — только
 * перепривязкой, которую провела завершённая операция contract-change);
 * `pending` — задача в черновике после такой перепривязки или её операция
 * ещё идёт (ждёт утверждения); `moved` — остановка не держится: другая
 * постановка, перепривязка без операции у вопроса с минимумами или другая
 * попытка, применение откажет.
 */
export type InputOrigin = 'holds' | 'rebound' | 'pending' | 'moved';

/** Начало причины движка «в графе идут попытки»: это ожидание, а не исправление. */
const ACTIVE_PROBLEM = 'в графе идут попытки';

/** Применение после перепривязки не перенесло ответ: транзакция откатывается, итог — как у applyInput. */
class NotCarried extends Error {
  constructor(
    readonly result: {
      requestId: string;
      mode: 'apply';
      rebound: true;
      applied: boolean;
      changed: boolean;
      lifecycle: InputRequest['lifecycle'];
      version: number;
      active?: { id: string; workId: string }[];
      blocker?: { code: string; message: string };
    },
  ) {
    super('Ответ не перенесён');
  }
}

/**
 * Шаг переноса ответа заменённого вопроса (F14). В черновике — перенос, затем
 * утверждение: утверждение той постановки, к которой ответ применён, его
 * сохраняет. Задача уже утверждена — перенос сразу: заменённый вопрос выдачу
 * не держит, и попытка без ответа может начаться раньше. Доска без
 * утверждённых задач (`unreleased`) основания в черновике не даёт: порядок —
 * пауза, утверждение, перенос, снятие паузы.
 */
const carryStep = (
  task: Pick<Task, 'id' | 'status' | 'approvedDigest'> | undefined,
  unreleased = false,
) =>
  ({
    unreleased: `the board of the task has no approved task yet, so the answer cannot be carried into the draft: pause the queue (queue_set), approve the task (workflow_start or review-plan --tasks ${task?.id ?? '<task>'}), carry the answer (input_context, input_review, input_target, input_apply), then lift the pause`,
    draft: `carry the answer while the task is a draft (input_context, input_review, input_target, input_apply), then approve the task (workflow_start or review-plan --tasks ${task?.id ?? '<task>'}): the approval keeps the carried answer when the spec is unchanged after the carry`,
    now: 'carry the answer now (input_context, input_review, input_target, input_apply): the superseded question does not hold the task, so pause the queue (queue_set) if an attempt without the answer must not start',
  })[carryOrder(task, unreleased)];

/** Порядок переноса: тот же выбор, что у `carryStep` (шаг пакета передачи — `apply-carry`). */
const carryOrder = (
  task: Pick<Task, 'status' | 'approvedDigest'> | undefined,
  unreleased: boolean,
): CarryOrder =>
  unreleased
    ? 'unreleased'
    : !task || task.status === 'draft' || !task.approvedDigest
      ? 'draft'
      : 'now';

/**
 * Шаг ведущего, пока цепочку после ответа ведёт сервер (`resume`): идущий
 * проход — ждать; остановка прохода — что сделать. `undefined` — обычный шаг.
 */
const resumeNext = (resume: ResumeView): string | undefined => {
  if (resume.auto)
    return 'DevContour continues on the server: it runs input_context, input_review (the configured reviewer), input_target and input_apply itself, with the same checks; do not run them yourself — read input_show or the task card for progress';
  switch (resume.phase) {
    case 'failed':
      return `DevContour could not review the answer automatically (${resume.detail ?? 'review failed'}): fix the cause (runtime, budget), then run input_context, input_review, input_target and input_apply yourself`;
    case 'blocked':
      return `the answer is reviewed but cannot be applied: ${resume.detail ?? 'no continuation target'}; resolve that cause, then input_target and input_apply${resume.detail?.startsWith('ATTEMPTS_EXHAUSTED') ? ' with reset.reason (the attempt budget of the task is spent)' : ''}`;
    case 'needs-lead':
      return resume.detail === 'requirement-change'
        ? 'the answer changes requirements: reopen and respecify the task, input_supersede with the same task, carry the answer (input_context, input_review, input_target, input_apply), then approve the task'
        : 'DevContour does not know the author runtime for the answer review: start the board job (workflow_start), or run input_context, input_review, input_target and input_apply yourself';
    default:
      return undefined;
  }
};

/**
 * Шаг ведущего по маршруту contract-change (F82): ответ принят как выбор,
 * оператор не отвечает заново; ведущий меняет названные контракты операцией,
 * после перепривязки и утверждения тот же ответ проходит ревью снова.
 */
const routeNext = (
  request: Pick<InputRequest, 'floors' | 'answers'>,
  route: ContractRoute | undefined,
  agent: boolean,
) => {
  const named = (route?.contracts ?? [])
    .map((c) => `${c.id} «${c.title}»${c.source ? ` (${c.source})` : ''}`)
    .join(', ');
  const operator = latestAnswer(request)?.actor.kind === 'operator';
  const after =
    'once the operation has rebound the task to the new revision and approved it again, the same answer is reviewed again on the new revision — ' +
    (agent && operator
      ? 'with a running server DevContour does it itself (context, review, target, apply); otherwise run input_context, input_review, input_target and input_apply'
      : agent
        ? 'run input_context, input_review, input_target and input_apply'
        : 'run input_context and input_review; the operator applies the answer in the panel') +
    '; the operator does not answer again';
  const floors = request.floors.length
    ? ' (the question has floors: only a completed contract-change operation started after the question counts, not a manual registration and task edit)'
    : '';
  const op = route?.operation;
  if (op && op.status !== 'completed')
    return `the answer is accepted; it needs an amendment of the pinned contract ${named}: contract-change ${op.id} is ${op.status} — continue it (devcontour contract-change --id ${op.id}${op.status === 'failed' ? `; or revise it with --revise --expected-version N, or abandon it with --abandon, which returns the question to the operator` : ''})${floors}; ${after}`;
  if (op?.status === 'completed' && !route?.waiting)
    return `the answer is accepted; it needs an amendment of the pinned contract ${named}, but the completed contract-change ${op.id} did not rebind this task: change the contract the task is bound to (devcontour contract-change --file proposal.json --author-runtime codex|claude)${floors}; ${after}`;
  if (route?.waiting)
    return `the answer is accepted; the task is rebound for the amendment of ${named} and waits for the contract-change operation to complete and for its approval (contract_change_status, workflow_start or review-plan --tasks)${floors}; ${after}`;
  return `the answer is accepted; the reviewer found that its only conflict is an amendment of the pinned contract ${named}: change the contract — write the amended contract file and run devcontour contract-change --file proposal.json --author-runtime codex|claude (the proposal names the same title and file)${floors}; ${after}`;
};

/** Кто действует: ведущий агент (агентский API), оператор (панель) или хост от его имени (CLI `--by host`). */
export type InputActorKind = 'lead' | 'operator' | 'host';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const requestId = z.string().regex(/^IR-[a-f0-9]{24}$/, 'Ожидается ID запроса IR-<24 hex>');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.number().int().positive();

export const inputStates = [
  'awaiting-answer',
  'answer-saved',
  'context-review',
  'review-rejected',
  'contract-change-required',
  'ready-to-apply',
  'applied-awaiting-claim',
  'delivered',
  'stale',
  'cancelled',
  'superseded',
] as const;
export type InputState = (typeof inputStates)[number];

/**
 * Вход с версией запроса: `expectedVersion` — версия, которую видел
 * действующий (поле `version` у `input_show` и `input_list`, флаг `--version`
 * у CLI). `version` — синоним (F72): ведущий передаёт поле под тем именем,
 * под которым его прочитал. Нужно одно из полей; оба с разными значениями —
 * отказ. После разбора остаётся только `expectedVersion`.
 */
const versionFields = { expectedVersion: version.optional(), version: version.optional() };
type Versioned = { expectedVersion?: number; version?: number };
/** JSON-схема входа называет обязательность одного из полей (сверку делает `versionCheck`). */
const versionRequired = { anyOf: [{ required: ['expectedVersion'] }, { required: ['version'] }] };
const versionCheck = (v: Versioned, ctx: z.RefinementCtx) => {
  if (v.expectedVersion === undefined && v.version === undefined)
    ctx.addIssue({
      code: 'custom',
      path: ['expectedVersion'],
      message: 'нужна версия запроса — поле version из input_show или input_list',
    });
  else if (
    v.expectedVersion !== undefined &&
    v.version !== undefined &&
    v.expectedVersion !== v.version
  )
    ctx.addIssue({
      code: 'custom',
      path: ['version'],
      message: 'version — синоним expectedVersion; передайте одно поле',
    });
};
const versionMerge = <T extends Versioned>({ version: alias, expectedVersion, ...rest }: T) => ({
  ...rest,
  expectedVersion: (expectedVersion ?? alias)!,
});

/** Предел обоснования предложения ведущего (знаков). */
const PROPOSAL_REASONING = 2000;

export const inputOperationInputs = {
  input_list: z.strictObject({
    taskId: id.optional(),
    repositoryId: id.optional(),
    state: z.enum(inputStates).optional(),
  }),
  input_show: z.strictObject({ requestId }),
  input_answer: z
    .strictObject({
      requestId,
      text: z.string().trim().min(1).max(INPUT_LIMITS.answer),
      optionId: z.string().max(40).optional(),
      kind: z.enum(['clarification', 'requirement-change']).default('clarification'),
      /**
       * Почему ведущий выбрал ответ: обязательна для ответа ведущего на
       * блокирующий технический вопрос (запись ответа хранит её и показывает
       * владельцу); у ответа оператора не нужна.
       */
      reason: z.string().trim().min(1).max(INPUT_LIMITS.reason).optional(),
      ...versionFields,
    })
    .meta(versionRequired)
    .superRefine(versionCheck)
    .transform(versionMerge),
  input_propose: z
    .strictObject({
      requestId,
      text: z.string().trim().min(1).max(INPUT_LIMITS.answer),
      optionId: z.string().min(1).max(40).optional(),
      kind: z.enum(['clarification', 'requirement-change']).default('clarification'),
      /** Почему ответ следует из контрактов и принятых файлов: читает оператор. */
      reasoning: z.string().trim().min(10).max(PROPOSAL_REASONING),
      ...versionFields,
    })
    .meta(versionRequired)
    .superRefine(versionCheck)
    .transform(versionMerge),
  input_context: z.strictObject({
    requestId,
    /** Сообщения обсуждения задачи, явно включённые в manifest снимка (кроме самих ответов). */
    messageIds: z
      .array(z.string().regex(/^DM-[0-9a-f-]{36}$/))
      .max(20)
      .optional(),
  }),
  input_review: z.strictObject({
    requestId,
    contextDigest: digest,
    authorRuntime: z.enum(['codex', 'claude']),
  }),
  input_target: z.strictObject({ requestId, contextDigest: digest }),
  input_apply: z
    .strictObject({
      requestId,
      answerDigest: digest,
      contextDigest: digest,
      targetDigest: digest,
      reset: z.strictObject({ reason: z.string().trim().min(10).max(2000) }).optional(),
      ...versionFields,
    })
    .meta(versionRequired)
    .superRefine(versionCheck)
    .transform(versionMerge),
  input_cancel: z
    .strictObject({
      requestId,
      reason: z.string().trim().min(3).max(1000),
      ...versionFields,
    })
    .meta(versionRequired)
    .superRefine(versionCheck)
    .transform(versionMerge),
  input_supersede: z
    .strictObject({
      requestId,
      reason: z.string().trim().min(3).max(1000),
      successorTaskId: id,
      ...versionFields,
    })
    .meta(versionRequired)
    .superRefine(versionCheck)
    .transform(versionMerge),
};

/** Ответ оператора из панели (сообщение обсуждения с ключом идемпотентности). */
const panelAnswer = z.strictObject({
  text: z.string().trim().min(1).max(INPUT_LIMITS.answer),
  optionId: z.string().max(40).optional(),
  kind: z.enum(['clarification', 'requirement-change']).optional(),
  expectedVersion: version,
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,80}$/)
    .optional(),
  supersedes: z
    .string()
    .regex(/^DM-[0-9a-f-]{36}$/)
    .optional(),
});

/** Сколько последних раундов ревью ответа показывает `show`. */
const REVIEW_ROUNDS_SHOWN = 5;

/** Сколько знаков прежних ответов показывает `show` (последний — целиком). */
const EARLIER_EXCERPT = 500;

/** Локальные записи аренды ревью ответа (`local_workflow`), ключ — ID запроса. */
const REVIEW_LEASE = 'input-review-lease';
/**
 * Раунды ревью ответа, маршрут contract-change которых признан при самом
 * ревью (F85): ключ — `<запрос>:<раунд>`, постановка и закреплённые
 * контракты задачи, которую ревью читало. Только эти раунды дают основание
 * переносу ответа в правленую постановку (`routeCarry`).
 */
const ROUTE_ROUNDS = 'input-route-round';
interface RouteRound {
  requestId: string;
  round: number;
  specDigest: string;
  pinned: string[];
  contracts: string[];
}
type InputReviewLease = { token: string; startedAt: string; leaseUntil: number };

/**
 * Предложение ответа ведущего (F37) — локальная запись, ключ — ID запроса.
 * Одно на запрос: новое заменяет прежнее. Ответом оно становится только
 * действием оператора («Подтвердить ответ ведущего»); запрос harness ведущий
 * этим не меняет.
 */
const PROPOSAL = 'input-proposal';
export interface InputProposal {
  requestId: string;
  taskId: string;
  /** Версия запроса, которую видел ведущий: другая версия — предложение устарело. */
  requestVersion: number;
  text: string;
  optionId: string | null;
  kind: 'clarification' | 'requirement-change';
  reasoning: string;
  by: 'lead' | 'host';
  at: string;
  /** Отпечаток содержимого и версии: подтверждение называет именно его. */
  digest: string;
}
/** Состояния, в которых ответ даёт оператор и предложение уместно. */
const proposable = new Set<InputState>(['awaiting-answer', 'review-rejected']);

const refuse = (code: string, message: string, status = 409) => {
  const error = new DomainError(message, status);
  (error as DomainError & { code?: string }).code = code;
  return error;
};

/** Задача с блокирующим вопросом → ID запроса: выдача, `ready` и блокеры их не пускают. */
export function inputHolds(h: DevContour): Map<string, string> {
  const { engine } = executionOf(h);
  const holds = new Map<string, string>();
  for (const r of engine.inputRequests()) if (blocksWork(r)) holds.set(r.workId, r.id);
  return holds;
}

/** Прочитанная часть журнала: вердикты по попыткам и последний seq. */
const verdictCache = new WeakMap<object, { seq: number; counted: Map<string, boolean> }>();

/**
 * Вердикты движка об остановках вопросом: ID попытки → засчитана ли
 * остановка в предел попыток (`attempt.diagnosed`, поле `counted`). Движок
 * решает это в момент остановки с тогдашним `maxAttempts`, поэтому
 * проекция берёт вердикт, а не выводит его заново по текущему пределу.
 * Журнал только дописывается: прочитанное хранится по базе, каждое чтение
 * дочитывает новые события.
 */
export function questionVerdicts(h: DevContour): ReadonlyMap<string, boolean> {
  const { store } = executionOf(h);
  let entry = verdictCache.get(h.store);
  if (!entry) verdictCache.set(h.store, (entry = { seq: 0, counted: new Map() }));
  for (;;) {
    const page = store.events(entry.seq, 500);
    if (!page.length) break;
    for (const e of page) {
      if (e.type === 'attempt.diagnosed' && e.runId && e.payload.failureKind === 'needs-input')
        entry.counted.set(e.runId, e.payload.counted);
      entry.seq = e.seq;
    }
  }
  return entry.counted;
}

/**
 * Вопрос, которым остановилась попытка: ID попытки → вопрос её блокирующего
 * запроса. Он нужен, чтобы отличить развилку, ставшую вопросом, от развилок,
 * которые движок только записал (`assumptionLines`). Без `workId` — по всем
 * задачам.
 */
export function stopQuestions(h: DevContour, workId?: string): Map<string, InputQuestion> {
  // Все запросы, а не фильтр движка по поручению: фильтр читает и проверяет
  // само поручение, и одна неполная запись задачи ломала бы карточку.
  const questions = new Map<string, InputQuestion>();
  for (const r of executionOf(h).engine.inputRequests())
    if (r.kind === 'question' && r.blocking && (!workId || r.workId === workId))
      questions.set(r.runId, r.question);
  return questions;
}

/**
 * Владелец отвечает на вопрос заново: сохранённый ответ — ведущего на вопрос,
 * который решает владелец (`leadAnswerHeld`, записан до правила ответов
 * ведущего), он ещё не применён, а исходная остановка держится. Одно
 * правило для шага `answer-operator` пакета передачи и формы «Ответить»
 * центра внимания — и при сдвинувшейся остановке: замену такого вопроса
 * сервис отклоняет, пока владелец не ответил. Ответ оператора со
 * сдвинувшейся остановкой (F85) сюда не входит — его выход — замена вопроса.
 */
export function ownerAnswersAgain(summary: { state: string; leadAnswerHeld?: true }) {
  return (
    !!summary.leadAnswerHeld &&
    [
      'answer-saved',
      'context-review',
      'ready-to-apply',
      'review-rejected',
      'contract-change-required',
      'stale',
    ].includes(summary.state)
  );
}

export class InputService {
  constructor(
    readonly h: DevContour,
    /** Каталог данных контура: артефакты раундов ревью ответа. */
    readonly root?: string,
    /** Runtime ревью ответа (тесты передают управляемые адаптеры). */
    readonly runtimes: Record<string, AgentAdapter> = adapters,
  ) {}

  private get engine() {
    return executionOf(this.h).engine;
  }

  private request(id: string): InputRequest {
    try {
      return this.engine.inputRequest(id);
    } catch (error) {
      throw toDomain(error);
    }
  }

  private task(taskId: string): Task {
    const task = this.h.store.read().tasks.find((t) => t.id === taskId);
    if (!task) throw new DomainError('Задача не найдена: ' + taskId, 404);
    return task;
  }

  private boardOf(taskId: string) {
    return this.h.store
      .read()
      .boards.find((b) => b.revisions.some((r) => r.taskIds.includes(taskId)));
  }

  /**
   * Перенос ответа в новую постановку, область записи которой выходит за
   * область роли (F15): исполнитель роли не вправе изменить эти пути, попытка
   * закончится отказом по области записи. Только для переноса: обычное
   * применение продолжает ту же постановку, что была при вопросе.
   */
  private carryScopeProblem(request: InputRequest, task: Task): string | undefined {
    if (request.lifecycle !== 'superseded') return undefined;
    const outside = outsideRoleScope(this.h.config, task);
    if (!outside.length) return undefined;
    return `Новая постановка задачи ${task.id}: ${roleScopeAdvice(this.h.config, task, outside)}; затем снова утвердите задачу и перенесите ответ`;
  }

  /**
   * Доска задачи без единой утверждённой задачи (все — черновики): граф не
   * выпущен, и основания продолжения нет — движок падал на нём TypeError.
   * Перенос в черновик тогда невозможен; порядок — пауза, утверждение,
   * применение до снятия паузы (заменённый вопрос выдачу не держит).
   */
  private unreleasedBoard(task: Task): string | undefined {
    const { engine } = executionOf(this.h);
    const graphId = engine.read((v) => v.work(task.id)?.graphId);
    if (!graphId || engine.read((v) => v.graph(graphId))) return undefined;
    return `Доска задачи ${task.id} ещё не выпущена (все её задачи — черновики): основания продолжения нет. Поставьте очередь на паузу (queue_set), утвердите задачу (workflow_start или review-plan --tasks ${task.id}), затем input_target и input_apply, и только потом снимите паузу`;
  }

  /** Отказ цепочки переноса до вызова модели: область записи вне роли. */
  private assertContinuable(request: InputRequest, task: Task) {
    const scope = this.carryScopeProblem(request, task);
    if (scope) throw refuse('ROLE_SCOPE', scope);
  }

  /**
   * Ведущий (агентский API или CLI `--by host`) отвечает и снимает вопрос
   * сам (Q7, R7-1) только в режиме `agent`: неблокирующий запрос — без
   * минимумов, блокирующий вопрос — только технический (`impact: technical`,
   * без минимумов, серьёзность до 9; правило `inputPolicy.leadAnswers`
   * harness). Вопрос, меняющий результат для пользователя, — владельцу.
   */
  leadMayDecide(
    request: Pick<InputRequest, 'kind' | 'blocking' | 'effectiveSeverity' | 'floors' | 'question'>,
  ) {
    return leadDecides(this.h.config, request);
  }

  /**
   * Сохранённый ответ ведущего (или хоста) на блокирующий вопрос, который
   * ведущий решать не вправе: ответ записан до обновления правила (вопрос
   * без `impact`) или до смены режима. Такой ответ не применяется и не
   * переносится — вопрос снова ждёт владельца. Причина отказа или `undefined`.
   */
  leadAnswerHeld(request: InputRequest) {
    if (!forOperator(request) || this.leadMayDecide(request)) return undefined;
    const last = latestAnswer(request);
    if (!last || last.actor.kind === 'operator') return undefined;
    return `Ответ на вопрос ${request.id} дал ведущий, но вопрос решает владелец (${
      request.floors.length
        ? 'критический: ' + request.floors.join(', ')
        : this.h.config.approvalMode === 'operator'
          ? 'approvalMode operator'
          : 'меняет результат для пользователя'
    }): ответ не применяется, владелец отвечает в панели`;
  }

  /* -------------------------------------------------------------- */
  /* Проекции                                                         */
  /* -------------------------------------------------------------- */

  /** Состояние запроса для панели и ведущего: только из записей, без вызова модели. */
  stateOf(
    view: ExecutionView,
    request: InputRequest,
    task?: Task,
  ): {
    state: InputState;
    approved?: boolean;
    round?: number;
    problems?: string[];
    route?: ContractRoute;
  } {
    if (request.lifecycle === 'pending') return { state: 'awaiting-answer' };
    if (request.lifecycle === 'cancelled') return { state: 'cancelled' };
    if (request.stale && !request.target && blocksWork(request)) return { state: 'stale' };
    if (linksAnswer(request))
      return { state: request.delivered ? 'delivered' : 'applied-awaiting-claim' };
    if (request.lifecycle === 'superseded') return { state: 'superseded' };
    if (request.lifecycle === 'applied')
      return { state: request.delivered ? 'delivered' : 'applied-awaiting-claim' };
    // answered
    const answer = latestAnswer(request);
    const last = inputReviewRounds(view, request.id).at(-1);
    if (!answer || !task || !last) return { state: 'answer-saved' };
    const current = last.digest === inputReviewDigest(this.h, task, request.id, answer.digest);
    // Маршрут contract-change (F82): ответ — выбор, которому нужна только
    // поправка закреплённого контракта; ход ведущего, карточка оператора
    // закрыта. Брошенная или устаревшая операция возвращает вопрос оператору.
    const contracts = last.approved ? [] : executionOf(this.h).store.stateOf(view).contracts;
    const route = last.approved ? undefined : this.routeOf(request, task, last, current, contracts);
    const failed = !!route?.operation && ROUTE_FAILED.has(route.operation.status);
    const routed = (waiting: boolean) => ({
      state: 'contract-change-required' as const,
      approved: false,
      round: last.round,
      route: {
        round: last.round,
        answeredBy: answer.actor.kind,
        contracts: routeContracts(route!.ids, contracts),
        ...(route!.operation
          ? { operation: { id: route!.operation.id, status: route!.operation.status } }
          : {}),
        ...(waiting ? { waiting: true as const } : {}),
      },
    });
    // Брошенная или устаревшая операция маршрута — до и после смены
    // основания одинаково: ответ, которому нужна поправка контракта, снова
    // решает оператор, причина названа.
    if (route && failed)
      return {
        state: 'review-rejected',
        approved: false,
        round: last.round,
        problems: [routeProblem(route.operation)],
      };
    if (!current) {
      // Задача уже перепривязана или в черновике, операция или утверждение
      // ещё впереди — ход ведущего, а не ревью того же ответа до новой
      // редакции. После утверждения (`rebound`) — обычное «сохранён»: проход
      // сервера или ведущий проводит ревью того же ответа на новой редакции.
      if (route && this.originOf(view, request) === 'pending') return routed(true);
      return { state: 'answer-saved' };
    }
    // Отклонённое ревью — своё состояние: в режиме оператора применить его
    // можно, но только осознанно (вердикт и находки видны, нужно подтверждение).
    if (!last.approved) {
      if (route) return routed(false);
      const proposed =
        this.h.config.approvalMode === 'operator'
          ? this.proposed(view, request, last.contextDigest ?? null)
          : undefined;
      const problems = proposed?.problems ?? [];
      return {
        state: 'review-rejected',
        approved: false,
        round: last.round,
        ...(problems.length ? { problems } : {}),
      };
    }
    const proposed = this.proposed(view, request, last.contextDigest ?? null);
    if (!proposed.problems.length)
      return { state: 'ready-to-apply', approved: true, round: last.round };
    return {
      state: 'context-review',
      approved: true,
      round: last.round,
      problems: proposed.problems,
    };
  }

  /**
   * Исходная остановка запроса (F39) — по тем же признакам, что у движка
   * (`originHolds`): задача на попытке вопроса (остановлена им или готова)
   * и то же содержание постановки. Изменение только перепривязкой контракта
   * проверяется точно (`reboundOnly`). Только чтение.
   */
  originOf(view: ExecutionView, request: InputRequest): InputOrigin {
    const work = view.work(request.workId);
    if (!work || view.attempts(work.id).at(-1)?.id !== request.runId) return 'moved';
    const basis = request.originBasis;
    const state = executionOf(this.h).store.stateOf(view);
    // Записи прежних версий без digest содержания — по digest постановки хоста.
    let changes: ReturnType<typeof reboundOf>;
    if (basis.contentDigest === undefined) {
      const task = state.tasks.find((t) => t.id === work.id);
      if (!task || specDigest(task) !== basis.orderDigest) return 'moved';
    } else if (orderContentDigest(work.order) !== basis.contentDigest) {
      changes = reboundOf(work.order, state.contracts, basis.contentDigest);
      if (!changes) return 'moved';
    }
    // Вопрос с минимумами решает оператор: его ответ переносится на новую
    // редакцию договора, только если её провела завершённая операция
    // contract-change (ревью контракта, перепривязка, утверждение плана), а
    // не одна форма изменения (ручная регистрация и правка задачи).
    let byOperation: 'yes' | 'pending' | 'no' = 'yes';
    if (changes && request.floors.length)
      byOperation = reboundByOperation(changes, this.operations(), work.id, request.createdAt);
    if (byOperation === 'no') return 'moved';
    const atOrigin =
      (work.status === 'failed' && work.failureKind === 'needs-input') || work.status === 'ready';
    if (!atOrigin)
      // Черновик после перепривязки ждёт утверждения (шаг plan contract-change).
      return work.status === 'draft' ? 'pending' : 'moved';
    if (byOperation === 'pending') return 'pending';
    return changes ? 'rebound' : 'holds';
  }

  /** Записи операций изменения контракта всех компонентов (только нужные проверке поля). */
  private operations() {
    return repositories(this.h.config).flatMap((r) =>
      Object.values(this.h.store.localRecords<RouteOperation>('contract-change', r.id)),
    );
  }

  /**
   * Маршрут раунда (F82), если он относится к последнему ответу и к
   * закреплённым контрактам: снимок раунда несёт последний ответ (новый
   * ответ маршрут прежнего не наследует), каждый названный контракт
   * закреплён за задачей, а после смены основания (`current: false`) —
   * закреплён или заменён в задаче более поздней редакцией той же цепочки
   * (порядок утверждения). `operation` — операция этого контракта после раунда.
   */
  private routeOf(
    request: InputRequest,
    task: Task,
    round: ReviewRecord,
    current: boolean,
    contracts: readonly Contract[],
  ) {
    const ids = routeRules(round, request);
    if (!ids || !round.contextDigest || !this.carries(request, round.contextDigest).ok)
      return undefined;
    const pinned = (id: string) => {
      if (task.contracts.includes(id)) return true;
      if (current) return false;
      const named = contracts.find((c) => c.id === id);
      if (!named) return false;
      return task.contracts.some((t) => {
        const now = contracts.find((c) => c.id === t);
        if (!now || !sameChain(now, named)) return false;
        const chain = orderRedactions(contracts.filter((c) => sameChain(c, now)));
        return chain.indexOf(now) > chain.indexOf(named) && chain.indexOf(named) >= 0;
      });
    };
    if (!ids.every(pinned)) return undefined;
    return { ids, operation: this.routeOperation(round, ids, contracts) };
  }

  /**
   * Предмет маршрута, который держит применение (F82): последний раунд по
   * текущему основанию назвал маршрут для последнего ответа. Держит и после
   * брошенной операции: применять ответ к прежней редакции нельзя.
   */
  private routeHolds(view: ExecutionView, request: InputRequest, task: Task) {
    const answer = latestAnswer(request);
    const last = inputReviewRounds(view, request.id).at(-1);
    if (!answer || !last || last.approved) return false;
    if (last.digest !== inputReviewDigest(this.h, task, request.id, answer.digest)) return false;
    const contracts = executionOf(this.h).store.stateOf(view).contracts;
    return !!this.routeOf(request, task, last, true, contracts);
  }

  /**
   * Перенос ответа маршрута contract-change в правленую постановку (F85):
   * ревью плана операции потребовало правки постановки задачи вопроса, и
   * исходная остановка уже не держится (`moved`), хотя ответ — тот же
   * ответ, которому маршрут назвал только поправку контракта. Тогда выход —
   * не решение оператора (замена критического вопроса), а перенос его же
   * ответа ведущим или проходом сервера: ответ снова проходит ревью на
   * правленой постановке, и только одобренный раунд по текущей постановке
   * переносится (`input_apply`: замена той же задачей и перенос одной
   * записью). Основание — снимки, а не журнал правок (правка, отмена
   * утверждения или импорт Git sync меняют digest постановки любым путём):
   *
   * - маршрут раунда признан при самом ревью (`ROUTE_ROUNDS`) на постановке
   *   времени вопроса, и снимок раунда несёт последний ответ;
   * - операция маршрута завершена, её редакция закреплена за задачей, и она
   *   перепривязала задачу после вопроса с той же постановкой, что была при
   *   вопросе (`reboundSpecs`: правка до операции — другое решение);
   * - постановка сейчас — та, что утверждена при завершении операции
   *   (`approvedSpecs`): позже её не меняли ни правкой, ни возвратом в
   *   черновик, ни синхронизацией;
   * - другой попытки после вопроса не было, задача на исходной остановке, а
   *   последний раунд по текущей постановке не отклонён.
   *
   * Новый ответ маршрут прежнего не наследует. Только чтение.
   */
  routeCarry(view: ExecutionView, request: InputRequest) {
    if (request.kind !== 'question' || !request.blocking || request.lifecycle !== 'answered')
      return false;
    const answer = latestAnswer(request);
    if (answer?.kind !== 'clarification') return false;
    const work = view.work(request.workId);
    if (!work || view.attempts(work.id).at(-1)?.id !== request.runId) return false;
    const atOrigin =
      (work.status === 'failed' && work.failureKind === 'needs-input') || work.status === 'ready';
    if (!atOrigin) return false;
    if (this.originOf(view, request) !== 'moved') return false;
    const state = executionOf(this.h).store.stateOf(view);
    const task = state.tasks.find((t) => t.id === request.workId);
    if (!task?.approvedDigest || specDigest(task) !== task.approvedDigest) return false;
    const rounds = inputReviewRounds(view, request.id);
    // Отклонение на правленой постановке — обычное отклонение: ответ
    // исправляет оператор, а выход из сдвинутой остановки снова его.
    const last = rounds.at(-1);
    if (
      last &&
      !last.approved &&
      last.digest === inputReviewDigest(this.h, task, request.id, answer.digest)
    )
      return false;
    const origin = request.originBasis.orderDigest;
    return rounds.some((round) => {
      const valid = this.h.store.localRecord<RouteRound>(
        ROUTE_ROUNDS,
        undefined,
        `${request.id}:${round.round}`,
      );
      if (!valid || valid.specDigest !== origin || !round.contextDigest) return false;
      if (!this.carries(request, round.contextDigest).ok) return false;
      const op = this.routeOperation(round, valid.contracts, state.contracts);
      if (op?.status !== 'completed' || !op.contractId) return false;
      if (!task.contracts.includes(op.contractId) || !op.rebound?.includes(task.id)) return false;
      if (reboundAt(op) < request.createdAt) return false;
      return (
        op.reboundSpecs?.[task.id] === origin && op.approvedSpecs?.[task.id] === task.approvedDigest
      );
    });
  }

  /**
   * Ревью ответа снова нужно потому, что маршрут contract-change сменил
   * основание (F82): последний раунд назвал проверенный маршрут для этого
   * ответа, а задача с тех пор перепривязана к новой редакции и утверждена
   * (`rebound`). Отклонённые по прежнему основанию ревью прохода сервера
   * тогда предела не тратят. Только чтение.
   */
  routeRebased(view: ExecutionView, request: InputRequest, task: Task) {
    const answer = latestAnswer(request);
    const last = inputReviewRounds(view, request.id).at(-1);
    if (!answer || !last || last.approved) return false;
    if (last.digest === inputReviewDigest(this.h, task, request.id, answer.digest)) return false;
    if (this.originOf(view, request) !== 'rebound') return this.routeCarry(view, request);
    const contracts = executionOf(this.h).store.stateOf(view).contracts;
    return !!this.routeOf(request, task, last, false, contracts);
  }

  /**
   * Операция изменения контракта маршрута (F82): начата после раунда,
   * который назвал маршрут, и меняет один из названных контрактов — тот же
   * компонент и файл (без файла — название) или новая редакция той же
   * цепочки. Последняя по началу; пересмотренная (`superseded`) уступает
   * преемнику.
   */
  private routeOperation(
    round: ReviewRecord,
    ids: readonly string[],
    contracts: readonly Contract[],
  ) {
    const named = ids.flatMap((id) => contracts.filter((c) => c.id === id));
    const fallback = repositories(this.h.config).some((r) => r.id === 'main')
      ? 'main'
      : repositories(this.h.config)[0].id;
    return this.operations()
      .filter((op) => {
        if (op.status === 'superseded' || op.startedAt < round.at) return false;
        const produced = op.contractId ? contracts.find((c) => c.id === op.contractId) : undefined;
        return named.some(
          (c) =>
            (produced && sameChain(produced, c)) ||
            (op.owner === (c.repositoryId ?? fallback) &&
              (c.source ? op.proposal?.file === c.source : op.proposal?.title === c.title)),
        );
      })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .at(-1);
  }

  /**
   * Причина ожидания исходной остановки (`pending`), называющая операцию
   * изменения контракта, которую она ждёт, и выход. Ответ переносит не
   * завершение операции, а `input_target`/`input_apply` или проход сервера.
   */
  private waitingProblem(taskId: string) {
    const op = waitingOperation(this.operations(), taskId);
    if (!op) return undefined;
    const carry = 'затем input_target и input_apply или проход сервера';
    return op.status === 'failed'
      ? `исходная остановка ждёт упавшую операцию изменения контракта ${op.id}: продолжите (contract-change --id ${op.id}), пересмотрите (contract-change --id ${op.id} --revise --expected-version ${op.version ?? 0}) или отмените (contract-change --id ${op.id} --abandon, затем вопрос заменяют); ${carry}`
      : `исходная остановка ждёт операцию изменения контракта ${op.id} (${op.status}): она продолжится сама или командой contract-change --id ${op.id}; ${carry}`;
  }

  /** Исходная остановка открытого блокирующего вопроса не держится: применение откажет (F39). */
  private movedOf(view: ExecutionView, request: InputRequest) {
    return (
      request.kind === 'question' &&
      request.blocking &&
      request.lifecycle === 'answered' &&
      this.originOf(view, request) === 'moved' &&
      !this.routeCarry(view, request)
    );
  }

  /**
   * Предложение цели движка с исходной остановкой: после перепривязки
   * контракта (`rebound`) причина «не в исходной остановке» снимается —
   * применение перенесёт ответ (`apply`, F39). Только чтение.
   */
  private proposed(view: ExecutionView, request: InputRequest, contextDigest: string | null) {
    const proposed = this.engine.proposeTarget(request.id, contextDigest);
    const origin = this.originOf(view, request);
    const answer = latestAnswer(request);
    // Перенос ответа маршрута в правленую постановку (F85) — как перепривязка.
    const rebound =
      (origin === 'rebound' && answer?.kind === 'clarification') ||
      (origin === 'moved' && this.routeCarry(view, request));
    const waiting = origin === 'pending' ? this.waitingProblem(request.workId) : undefined;
    return {
      ...proposed,
      origin,
      rebound,
      // Ожидание операции заменяет совет движка заменить вопрос: путь
      // rebound ещё открыт, и причина ожидания идёт первой.
      problems: rebound
        ? proposed.problems.filter((p) => !p.startsWith(ORIGIN_PROBLEM))
        : waiting
          ? [waiting, ...proposed.problems.filter((p) => !p.startsWith(ORIGIN_PROBLEM))]
          : proposed.problems,
    };
  }

  /** Кто действует следующим и что делает. */
  private nextOf(
    request: InputRequest,
    state: InputState,
    task?: Task,
    proposed = false,
    resume?: ResumeView,
    /** Причины, по которым применение сейчас откажет, и исходная остановка (F39). */
    blocked: { problems?: string[]; moved?: boolean; route?: ContractRoute } = {},
  ) {
    const agent = this.h.config.approvalMode === 'agent';
    const lead = this.leadMayDecide(request);
    // Исходная остановка не держится (постановка изменилась не только
    // перепривязкой контракта, перепривязка вопроса с минимумами — без
    // операции contract-change, или была другая попытка): input_apply
    // откажет, и проход сервера её не доведёт — раньше его фазы. Выход —
    // снять вопрос или заменить его той же задачей и перенести ответ; у
    // вопроса, который ведущий не решает, это делает оператор (F39).
    if (blocked.moved) {
      const why =
        'the stop no longer holds (the task spec changed after the question, not only by a contract-change rebinding, or another attempt ran): input_apply would be refused';
      if (lead)
        return {
          actor: 'lead' as const,
          next: `${why}; input_supersede with the same task and carry the answer (input_context, input_review, input_target, input_apply), or input_cancel`,
        };
      return {
        actor: 'operator' as const,
        next:
          `${why}, and the lead may not supersede this question; the operator cancels it in the panel (${hrefs.input(request.workId)}) or supersedes it with the same task (devcontour input-supersede --by operator), then ` +
          (agent
            ? 'the lead carries the answer (input_context, input_review, input_target, input_apply)'
            : 'the lead rebuilds and reviews the answer snapshot (input_context, input_review) and the operator applies the carry in the panel'),
      };
    }
    // Цепочку после ответа ведёт сервер (`InputResumer`): ведущему делать
    // нечего, пока проход идёт; остановку прохода шаг называет.
    if (resume) {
      const step = resumeNext(resume);
      if (step) return { actor: 'lead' as const, next: step };
    }
    // Заменённый вопрос ждёт переноса ответа. Выдачу он не держит (правило
    // движка), поэтому шаг называет порядок: перенос в черновике, затем
    // утверждение — оно сохраняет перенесённый ответ (F14).
    if (
      state === 'superseded' &&
      request.closed?.carry &&
      !request.target &&
      !this.leadAnswerHeld(request)
    )
      return {
        actor: 'lead' as const,
        next: carryStep(task, !!task && !!this.unreleasedBoard(task)),
      };
    // Ответ ведущего на вопрос владельца не доводится: отвечает владелец.
    if (
      this.leadAnswerHeld(request) &&
      [
        'answer-saved',
        'context-review',
        'ready-to-apply',
        'review-rejected',
        'contract-change-required',
        'stale',
      ].includes(state)
    )
      return {
        actor: 'operator' as const,
        next: `the saved answer is the lead's, but this question is the owner's (it changes the result for the user, is critical, or approvalMode is operator): the operator answers in the panel: ${hrefs.input(request.workId)}`,
      };
    switch (state) {
      case 'awaiting-answer':
        return request.kind === 'follow-up'
          ? {
              actor: 'lead' as const,
              next: 'input_cancel (assumption accepted) or input_supersede',
            }
          : lead
            ? { actor: 'lead' as const, next: 'input_answer, or the operator answers in the panel' }
            : {
                actor: 'operator' as const,
                next: proposed
                  ? `the operator confirms the lead's proposed answer or answers differently in the panel: ${hrefs.input(request.workId)}`
                  : `answer in the panel: ${hrefs.input(request.workId)}; the lead may propose an answer (input_propose) for the operator to confirm`,
              };
      case 'answer-saved':
      case 'stale':
        return {
          actor: 'lead' as const,
          next:
            state === 'stale'
              ? 'rebuild the context: input_context, input_review, input_target, input_apply'
              : 'input_context, then input_review, input_target, input_apply',
        };
      case 'context-review':
      case 'ready-to-apply':
        // Причины отказа, кроме ожидания идущих попыток доски: сначала их.
        if (state === 'context-review' && agent) {
          const real = (blocked.problems ?? []).filter((p) => !p.startsWith(ACTIVE_PROBLEM));
          if (real.length)
            return {
              actor: 'lead' as const,
              next: `input_apply cannot apply the answer now: resolve the problems first (${real.join('; ').slice(0, 500)}), then input_target and input_apply`,
            };
        }
        return agent
          ? { actor: 'lead' as const, next: 'input_target, then input_apply' }
          : {
              actor: 'operator' as const,
              next: `apply in the panel: ${hrefs.input(request.workId)}`,
            };
      case 'review-rejected':
        return agent && lead
          ? {
              actor: 'lead' as const,
              next:
                'the reviewer rejected the answer: read the findings (input_show); correct the answer, or reopen and respecify the task' +
                contractRoute(request),
            }
          : agent
            ? {
                actor: 'operator' as const,
                next:
                  (proposed
                    ? `the reviewer rejected the answer to a question the lead may not decide: the operator confirms the lead's proposed correction or corrects the answer in the panel (${hrefs.input(request.workId)})`
                    : `the reviewer rejected the answer to a question the lead may not decide: the operator reads the findings and corrects the answer in the panel (${hrefs.input(request.workId)}); the lead may propose a corrected answer (input_propose)`) +
                  contractRoute(request),
              }
            : {
                actor: 'operator' as const,
                next: proposed
                  ? `the reviewer rejected the answer: read the findings in the panel (${hrefs.input(request.workId)}); confirm the lead's proposed correction, correct the answer, or apply only with explicit confirmation`
                  : `the reviewer rejected the answer: read the findings in the panel (${hrefs.input(request.workId)}); correct the answer, or apply only with explicit confirmation; the lead may propose a corrected answer (input_propose)`,
              };
      case 'contract-change-required':
        return { actor: 'lead' as const, next: routeNext(request, blocked.route, agent) };
      case 'applied-awaiting-claim':
        return { actor: 'lead' as const, next: 'wait for the next attempt of the task' };
      default:
        return { actor: 'lead' as const, next: 'none' };
    }
  }

  /**
   * Снимок состояния для сводок: читается один раз на операцию, задачи,
   * попытки и доска — по задаче (доска — первая, в ревизии которой задача
   * есть, как у `boardOf`). Список запросов не перечитывает базу и не
   * фильтрует все попытки на каждый запрос.
   */
  private summaryContext() {
    const current = this.h.store.view();
    const tasks = new Map(current.tasks.map((t) => [t.id, t]));
    const runs = new Map<string, (typeof current.runs)[number][]>();
    for (const r of current.runs) {
      const own = runs.get(r.taskId);
      if (own) own.push(r);
      else runs.set(r.taskId, [r]);
    }
    const boards = new Map<string, string>();
    for (const b of current.boards)
      for (const r of b.revisions)
        for (const id of r.taskIds) if (!boards.has(id)) boards.set(id, b.id);
    return { tasks, runs, boards };
  }

  /** Сводка запроса без текста вопроса и ответов. */
  private summary(view: ExecutionView, request: InputRequest, context = this.summaryContext()) {
    const task = context.tasks.get(request.workId);
    const state = this.stateOf(view, request, task);
    const proposal = this.proposalOf(request, state.state);
    // Исходная остановка не держится (F39): проход сервера её не доведёт,
    // выход — замена или снятие вопроса; фаза прохода называет, кто решает.
    const moved = this.movedOf(view, request);
    // Продолжение после ответа, которое ведёт сервер (фаза и кто ответил).
    const resume = resumeOf(
      this.h,
      request,
      state.state,
      task,
      context.boards.get(request.workId),
      Date.now(),
      moved ? (this.leadMayDecide(request) ? 'lead' : 'operator') : undefined,
      !!task && state.state === 'answer-saved' && this.routeRebased(view, request, task),
    );
    // Повторные остановки вопросом по задаче: сигнал оператору и ведущему.
    // Сводка несёт только счёт и предел (вперёд, по текущему `maxAttempts`).
    const stops = questionStops(context.runs.get(request.workId) ?? [], this.h.config.maxAttempts);
    return {
      requestId: request.id,
      taskId: request.workId,
      boardId: context.boards.get(request.workId) ?? null,
      repositoryId: task?.repositoryId ?? null,
      kind: request.kind,
      blocking: request.blocking,
      lifecycle: request.lifecycle,
      ...state,
      version: request.version,
      severity: request.effectiveSeverity,
      floors: request.floors,
      criticalHits: request.criticalHits.length,
      ...(request.normalized ? { normalized: true } : {}),
      ...(request.stale ? { stale: { reason: request.stale.reason, at: request.stale.at } } : {}),
      answers: request.answers.length,
      // Текущее предложение ответа ведущего (F37): текст — в `input_show`.
      ...(proposal?.current
        ? {
            proposal: {
              digest: proposal.record.digest,
              by: proposal.record.by,
              at: proposal.record.at,
            },
          }
        : {}),
      createdAt: request.createdAt,
      ...(stops.count >= REPEATED_QUESTION_STOPS
        ? {
            questionStops: {
              count: stops.count,
              limit: stops.limit,
              exhausted: stops.exhausted,
            },
          }
        : {}),
      ...(resume ? { resume } : {}),
      ...(moved ? { moved: true as const } : {}),
      // Сохранённый ответ ведущего на вопрос владельца (до правила ответов ведущего).
      ...(this.leadAnswerHeld(request) ? { leadAnswerHeld: true as const } : {}),
      ...this.nextOf(request, state.state, task, !!proposal?.current, resume, {
        problems: state.problems,
        moved,
        ...(state.route ? { route: state.route } : {}),
      }),
    };
  }

  list(raw: unknown = {}) {
    const input = inputOperationInputs.input_list.parse(raw);
    const { engine } = executionOf(this.h);
    try {
      const requests = engine.inputRequests(input.taskId ? { workId: input.taskId } : {});
      return engine.read((view) => {
        const context = this.summaryContext();
        const all = requests.map((r) => this.summary(view, r, context));
        return {
          requests: all.filter(
            (r) =>
              (!input.repositoryId || r.repositoryId === input.repositoryId) &&
              (!input.state || r.state === input.state),
          ),
        };
      });
    } catch (error) {
      throw toDomain(error);
    }
  }

  /**
   * Заменённые вопросы, ответ которых ждёт переноса (F14): заменённый вопрос
   * выдачу не держит, и пакет harness его не называет — шаг пакета передачи
   * ведущего (`apply-carry`) берёт их отсюда: только перенос, который движок
   * сейчас разрешил бы (`carryAllowed`), в задачу, которая не снята и не
   * принята.
   */
  pendingCarries() {
    const { engine } = executionOf(this.h);
    try {
      const requests = engine.inputRequests({});
      return engine.read((view) => {
        const context = this.summaryContext();
        return requests.flatMap((request) => {
          if (request.kind !== 'question' || !request.blocking || request.target) return [];
          // Ответ ведущего на вопрос владельца не переносится (`leadAnswerHeld`).
          if (this.leadAnswerHeld(request)) return [];
          // Переносить некуда: задача снята или принята (движок откажет).
          const task = context.tasks.get(request.workId);
          if (!task || task.status === 'cancelled' || task.status === 'done') return [];
          const work = view.work(request.workId);
          if (work?.status === 'cancelled' || work?.status === 'done') return [];
          if (this.stateOf(view, request, task).state !== 'superseded') return [];
          // Право переноса — правило движка сейчас; отметка `closed.carry` —
          // лишь запись момента замены.
          if (!engine.carryAllowed(view, request)) return [];
          const unreleased = !!this.unreleasedBoard(task);
          return [
            {
              requestId: request.id,
              taskId: request.workId,
              boardId: context.boards.get(request.workId) ?? null,
              order: carryOrder(task, unreleased),
              /** Идущие попытки графа доски: перенос подождёт их окончания. */
              active: unreleased ? [] : this.activeInGraph(task.id).map((a) => a.id),
            },
          ];
        });
      });
    } catch (error) {
      throw toDomain(error);
    }
  }

  /** Запрос целиком: последний ответ полностью, прежние — digest и начало (Q9). */
  show(raw: unknown) {
    const { requestId: rid } = inputOperationInputs.input_show.parse(raw);
    const request = this.request(rid);
    const { engine } = executionOf(this.h);
    return engine.read((view) => {
      const last = request.answers.length;
      // Предложение ведущего целиком (F37) вместо краткой формы сводки;
      // `current: false` — вопрос изменился или на него уже ответили:
      // подтвердить его нельзя.
      const summary = this.summary(view, request);
      const proposal = this.proposalOf(request, summary.state);
      return {
        ...summary,
        proposal: proposal ? { ...proposal.record, current: proposal.current } : undefined,
        question: request.question,
        draft: request.draft,
        criticalPaths: request.criticalHits,
        ...(request.normalized ? { normalizedFields: request.normalized } : {}),
        answers: request.answers.map((a, i) =>
          i + 1 === last
            ? a
            : {
                revision: a.revision,
                kind: a.kind,
                optionId: a.optionId,
                actor: a.actor,
                ...(a.messageRef ? { messageRef: a.messageRef } : {}),
                ...(a.basis ? { basis: a.basis } : {}),
                ...(a.reason ? { reason: a.reason } : {}),
                digest: a.digest,
                at: a.at,
                excerpt: a.text.slice(0, EARLIER_EXCERPT),
                clipped: a.text.length > EARLIER_EXCERPT,
              },
        ),
        // Последние раунды (не больше пяти): вердикт, итог и открытые находки
        // последнего — ответ остаётся в пределе агентского API.
        reviews: inputReviewRounds(view, rid)
          .slice(-REVIEW_ROUNDS_SHOWN)
          .map((r, i, all) => ({
            round: r.round,
            approved: r.approved,
            contextDigest: r.contextDigest ?? null,
            summary: r.summary.slice(0, 1000),
            at: r.at,
            ...(i === all.length - 1
              ? {
                  findings: r.findings
                    .filter((f) => f.status === 'open')
                    .slice(0, 10)
                    .map((f) => ({ severity: f.severity, message: f.message.slice(0, 500) })),
                }
              : {}),
          })),
        ...(request.target ? { target: request.target } : {}),
        ...(request.delivered ? { delivered: request.delivered } : {}),
        ...(request.closed ? { closed: request.closed } : {}),
      };
    });
  }

  /* -------------------------------------------------------------- */
  /* Ответ, отмена, замена                                            */
  /* -------------------------------------------------------------- */

  answer(raw: unknown, actor: InputActorKind, link: { messageRef?: string } = {}) {
    const input = inputOperationInputs.input_answer.parse(raw);
    const request = this.request(input.requestId);
    if (actor !== 'operator' && !this.leadMayDecide(request))
      throw refuse(
        'OPERATOR_ANSWERS',
        request.floors.length
          ? `Вопрос ${request.id} критический (${request.floors.join(', ')}): отвечает оператор в панели`
          : this.h.config.approvalMode === 'operator'
            ? `В approvalMode operator на вопрос ${request.id} отвечает оператор в панели`
            : impactOf(request.question) !== 'technical'
              ? `Вопрос ${request.id} меняет результат для пользователя (impact ${request.question.impact ?? 'не указан'}): отвечает владелец в панели; ведущий может предложить ответ (input_propose)`
              : `Вопрос ${request.id} серьёзнее порога ответов ведущего (${request.effectiveSeverity} > ${LEAD_ANSWERS.maxSeverity}): отвечает владелец в панели; ведущий может предложить ответ (input_propose)`,
        403,
      );
    // Технический вопрос ведущий решает с записанной причиной: её читает владелец.
    if (actor !== 'operator' && forOperator(request) && !input.reason)
      throw refuse(
        'INVALID_INPUT',
        `Вопрос ${request.id}: ответ ведущего на технический вопрос — с причиной (reason, CLI --reason): почему этот вариант`,
        400,
      );
    // Ответ и решение за владельца — одна транзакция: записанный ответ без
    // записи решения не остаётся (вложенный `atomic`, как у ответа из обсуждения).
    return this.h.store.atomic(() => this.answerNow(request, input, actor, link));
  }

  private answerNow(
    request: InputRequest,
    input: z.infer<typeof inputOperationInputs.input_answer>,
    actor: InputActorKind,
    link: { messageRef?: string },
  ) {
    try {
      const result = this.engine.answerInput(
        request.id,
        {
          text: input.text,
          optionId: input.optionId ?? null,
          kind: input.kind,
          // Ведущий через CLI (`--by host`) отвечает на блокирующий вопрос по
          // тому же правилу политики, что агентский API: движок проверяет его
          // и записывает правило (`basis`) только у актёра `lead`.
          actor: { kind: actor === 'host' && forOperator(request) ? 'lead' : actor },
          ...(link.messageRef ? { messageRef: link.messageRef } : {}),
          // Причина — только у ответа ведущего: ответ оператора её не несёт.
          ...(actor !== 'operator' && input.reason ? { reason: input.reason } : {}),
        },
        input.expectedVersion,
      );
      // Ведущий изменил требования за владельца — решение за владельца
      // записывает сам инструмент, по состоянию запроса (и при повторе).
      this.standInOf(request.id, actor);
      return {
        requestId: request.id,
        lifecycle: result.request.lifecycle,
        version: result.request.version,
        revision: result.answer.revision,
        answerDigest: result.answer.digest,
        changed: result.changed,
        ...(result.answer.kind === 'requirement-change'
          ? {
              nextStep:
                'requirement change: reopen and respecify the task (devcontour reopen, task_edit) within the write scope of its role (paths of another role need a separate task), input_supersede with the same task, carry the answer while the task is a draft (input_context, input_review, input_target, input_apply), then approve the task (workflow_start or review-plan): the approval of that spec keeps the carried answer',
            }
          : { nextStep: 'input_context' }),
      };
    } catch (error) {
      throw toDomain(error);
    }
  }

  cancel(raw: unknown, actor: InputActorKind) {
    const input = inputOperationInputs.input_cancel.parse(raw);
    const request = this.request(input.requestId);
    // R7-1: снять блокирующий вопрос — то же право, что ответить на него.
    // Неблокирующий запрос ведущему (follow-up) ведущий закрывает сам.
    if (actor !== 'operator' && request.blocking && !this.leadMayDecide(request))
      throw refuse(
        'OPERATOR_ANSWERS',
        `Вопрос ${request.id} снимает оператор в панели: ${
          request.floors.length ? 'вопрос критический' : 'approvalMode operator'
        }`,
        403,
      );
    return this.h.store.atomic(() => this.cancelNow(request, input, actor));
  }

  private cancelNow(
    request: InputRequest,
    input: z.infer<typeof inputOperationInputs.input_cancel>,
    actor: InputActorKind,
  ) {
    try {
      const result = this.engine.cancelInput(
        request.id,
        { by: actor, reason: input.reason },
        input.expectedVersion,
      );
      // Ведущий принял допущение исполнителя (follow-up) — решение за
      // владельца записывает сам инструмент в той же транзакции.
      this.standInOf(request.id, actor, input.reason);
      return {
        requestId: request.id,
        lifecycle: result.request.lifecycle,
        version: result.request.version,
        changed: result.changed,
      };
    } catch (error) {
      throw toDomain(error);
    }
  }

  /**
   * Решение за владельца, которого требует состояние запроса: последний
   * ответ — изменение требований не от оператора, или follow-up закрыт не
   * оператором (допущение принято). Запись идемпотентна по ключу запроса,
   * поэтому повтор операции дописывает недостающую. Автор — `runtime`
   * (инструмент): ведущий не пишет под этим автором, не занимает его ключи
   * и не исправляет запись. Новая версия ответа заменяет нерешённую запись
   * прежней версии, а не добавляет вторую карточку.
   */
  private standInOf(requestId: string, actor: InputActorKind, cancelReason?: string) {
    // Вызов оператора не пишет решение за ведущего, даже когда состояние
    // запроса его называет (запрос закрыт раньше, прежней версией).
    if (actor === 'operator') return;
    const request = this.request(requestId);
    const last = request.answers.at(-1);
    const discussion = new DiscussionService(this.h);
    const task = this.h.store.read().tasks.find((t) => t.id === request.workId);
    const affects = request.question.affects;
    const base = {
      question: request.question.question,
      impact:
        `Постановка и результат задачи «${task?.title ?? request.workId}»` +
        (affects.length ? `; затронуто: ${affects.join(', ')}` : '') +
        (request.criticalHits.length
          ? `; критические пути: ${request.criticalHits.slice(0, 5).join(', ')}`
          : ''),
    };
    // Допущение принято именно этим закрытием (или его повтором): причина
    // закрытия — причина этого вызова. Follow-up, закрытый движком при отмене
    // задачи, своей причиной («Поручение отменено») сюда не попадает.
    const closedHere =
      cancelReason !== undefined &&
      request.closed !== undefined &&
      [cancelReason, cancelReason.trim().slice(0, 1000)].includes(request.closed.reason);
    if (
      request.kind === 'follow-up' &&
      request.lifecycle === 'cancelled' &&
      request.closed &&
      request.closed.by !== 'operator' &&
      request.closed.by !== 'controller'
    ) {
      if (!closedHere) return;
      const q = request.question;
      const chosen =
        q.options.find((o) => o.id === q.recommended)?.label ?? q.options[0]?.label ?? '—';
      discussion.recordStandIn(
        request.workId,
        {
          ...base,
          text: `Ведущий принял допущение исполнителя: ${chosen}. Основание исполнителя: ${q.rationale || '—'}. Ведущий: ${request.closed.reason}`,
        },
        `si-${request.id}-accepted`,
      );
      return;
    }
    if (!last || last.kind !== 'requirement-change' || last.actor.kind === 'operator') return;
    // Прежние записи этого запроса — по ключам версий ответа.
    const earlier = request.answers
      .slice(0, -1)
      .map((a) => `si-${request.id}-r${a.revision}`)
      .reverse();
    discussion.recordStandIn(
      request.workId,
      {
        ...base,
        text: `Ведущий ответил на вопрос исполнителя изменением требований: ${last.text}`,
      },
      `si-${request.id}-r${last.revision}`,
      earlier,
    );
  }

  /**
   * Заменить вопрос преемником (изменение требований). Блокирующий вопрос —
   * той же задачей после изменения её собственной постановки (черновик,
   * новая постановка, затем замена и перенос ответа): пока постановка
   * прежняя — 409 `SPEC_UNCHANGED`, ведущему без права ответа — 403
   * `OPERATOR_ANSWERS`. Неблокирующий follow-up можно заменить и новой
   * задачей той же доски, созданной после него (например, заменой из
   * корректировки доски).
   */
  supersede(raw: unknown, actor: InputActorKind) {
    const input = inputOperationInputs.input_supersede.parse(raw);
    const request = this.request(input.requestId);
    const state = this.h.store.read();
    const successor = state.tasks.find((t) => t.id === input.successorTaskId);
    if (!successor) throw new DomainError('Преемник не найден: ' + input.successorTaskId, 404);
    const open = request.lifecycle === 'pending' || request.lifecycle === 'answered';
    // Замена снимает блокировку так же, как отмена: то же право, что ответить
    // (R7-1). Иначе ведущий обошёл бы правило оператора заменой и task_retry.
    if (open && actor !== 'operator' && request.blocking && !this.leadMayDecide(request))
      throw refuse(
        'OPERATOR_ANSWERS',
        `Вопрос ${request.id} заменяет оператор: ${
          request.floors.length
            ? 'вопрос критический'
            : this.h.config.approvalMode === 'operator'
              ? 'approvalMode operator'
              : 'вопрос меняет результат для пользователя'
        }`,
        403,
      );
    // Замена перенесла бы ответ ведущего на вопрос владельца, который не
    // применяется: сначала отвечает владелец (или снимает вопрос).
    const held = open ? this.leadAnswerHeld(request) : undefined;
    if (held)
      throw refuse(
        'OPERATOR_ANSWERS',
        held + '; замените вопрос после ответа владельца или снимите его',
        403,
      );
    // Пока исходная остановка держится (постановка задачи прежняя, задача на
    // попытке вопроса), продолжение — только ответ и applyInput. Замена
    // освободила бы задачу для повтора без ответа.
    if (open && request.blocking && !this.specChanged(request))
      throw refuse(
        'SPEC_UNCHANGED',
        `Постановка задачи ${request.workId} не изменилась после вопроса ${request.id} (в том числе в черновике): ответьте и примените ответ, снимите вопрос (оператор) или верните задачу в черновик, измените постановку и затем замените вопрос той же задачей`,
        409,
      );
    const sameTask = successor.id === request.workId;
    const board = this.boardOf(request.workId);
    const onBoard = board?.revisions.some((r) => r.taskIds.includes(successor.id));
    if (!sameTask && (!onBoard || successor.createdAt < request.createdAt))
      throw new DomainError(
        `Преемник ${successor.id} должен быть задачей той же доски, созданной после вопроса ${request.id} (корректировка или новая редакция)`,
        409,
      );
    try {
      const result = this.engine.supersedeInput(
        request.id,
        { by: actor, reason: input.reason, successor: successor.id },
        input.expectedVersion,
      );
      return {
        requestId: request.id,
        lifecycle: result.request.lifecycle,
        version: result.request.version,
        successor: successor.id,
        carry: result.request.closed?.carry ?? false,
        changed: result.changed,
        ...(result.request.closed?.carry
          ? { nextStep: carryStep(successor, !!this.unreleasedBoard(successor)) }
          : {}),
      };
    } catch (error) {
      throw toDomain(error);
    }
  }

  /* -------------------------------------------------------------- */
  /* Предложение ответа ведущего (F37)                                */
  /* -------------------------------------------------------------- */

  /**
   * Ведущий предлагает ответ на вопрос, на который отвечает оператор
   * (минимумы или approvalMode operator): текст, вариант, вид и обоснование.
   * Ответа в запросе это не создаёт — его записывает только оператор,
   * подтвердив предложение (`confirmProposalInTask`) или ответив иначе.
   * Вопрос, на который ведущий вправе ответить сам, — 409 `LEAD_ANSWERS`.
   */
  propose(raw: unknown, actor: InputActorKind) {
    const input = inputOperationInputs.input_propose.parse(raw);
    if (actor === 'operator')
      throw refuse(
        'OPERATOR_ANSWERS',
        'Оператор отвечает сам: предложение ответа — операция ведущего агента',
        403,
      );
    const request = this.request(input.requestId);
    if (request.kind !== 'question' || !request.blocking)
      throw refuse(
        'NOT_READY',
        `Запрос ${request.id} — не блокирующий вопрос: предложение ответа не нужно`,
      );
    if (this.leadMayDecide(request))
      throw refuse(
        'LEAD_ANSWERS',
        `На вопрос ${request.id} ведущий отвечает сам (минимумов нет, approvalMode agent): input_answer`,
      );
    if (request.version !== input.expectedVersion)
      throw refuse(
        'REVISION_CONFLICT',
        `Запрос ${request.id}: версия ${request.version}, ожидалась ${input.expectedVersion}; перечитайте запрос`,
      );
    const task = this.h.store.read().tasks.find((t) => t.id === request.workId);
    const { state } = this.engine.read((view) => this.stateOf(view, request, task));
    if (!proposable.has(state))
      throw refuse(
        'NOT_READY',
        `Вопрос ${request.id} в состоянии ${state}: предложение ответа — только пока оператор отвечает (awaiting-answer или review-rejected)`,
      );
    // Ответов у запроса не больше предела движка: подтвердить такое
    // предложение было бы нельзя.
    if (request.answers.length >= INPUT_LIMITS.answers)
      throw refuse(
        'ANSWER_LIMIT',
        `У вопроса ${request.id} уже ${request.answers.length} ответов — предел ${INPUT_LIMITS.answers}: оператор отвечает в карточке задачи или снимает вопрос`,
      );
    if (input.optionId && !request.question.options.some((o) => o.id === input.optionId))
      throw new DomainError(
        `Варианта ${input.optionId} у вопроса ${request.id} нет: ${request.question.options.map((o) => o.id).join(', ') || 'вариантов нет'}`,
        400,
      );
    const content = {
      requestId: request.id,
      requestVersion: request.version,
      text: input.text,
      optionId: input.optionId ?? null,
      kind: input.kind,
      reasoning: input.reasoning,
    };
    const digestOf = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const store = this.h.store;
    return store.atomic(() => {
      const held = store.localRecord<InputProposal>(PROPOSAL, undefined, request.id);
      const changed = held?.digest !== digestOf;
      if (changed)
        store.saveLocal(PROPOSAL, undefined, request.id, {
          ...content,
          taskId: request.workId,
          by: actor === 'host' ? 'host' : 'lead',
          at: new Date().toISOString(),
          digest: digestOf,
        } satisfies InputProposal);
      return {
        requestId: request.id,
        proposalDigest: digestOf,
        requestVersion: request.version,
        changed,
        nextStep: `the operator confirms the proposed answer in one click or answers differently in the panel (${hrefs.input(request.workId)}); you never answer this question yourself. A newer input_propose replaces this proposal`,
      };
    });
  }

  /** Запись предложения ведущего как есть (действительность — `proposal` сводки). */
  proposalRecord(requestId: string) {
    return this.h.store.localRecord<InputProposal>(PROPOSAL, undefined, requestId);
  }

  /**
   * Предложение ведущего по запросу и его действительность: текущее, пока
   * версия запроса та, что видел ведущий, а ответ даёт оператор.
   */
  private proposalOf(request: InputRequest, state?: InputState) {
    const record = this.h.store.localRecord<InputProposal>(PROPOSAL, undefined, request.id);
    if (!record) return undefined;
    const current =
      record.requestVersion === request.version &&
      (state === undefined || proposable.has(state)) &&
      !this.leadMayDecide(request);
    return { record, current };
  }

  /**
   * Оператор подтверждает предложение ведущего (панель, центр внимания):
   * сервер записывает обычный ответ оператора с содержимым предложения —
   * тот же путь, что ответ из формы (`answerInTask`). Подтверждение называет
   * отпечаток показанного предложения и версию запроса: изменённое
   * предложение или вопрос — 409. Запись предложения снимается в той же
   * транзакции. Агентского API у этого действия нет.
   */
  confirmProposalInTask(taskId: string, requestId: string, raw: unknown) {
    const request = this.ofTask(taskId, requestId);
    const v = z.strictObject({ proposalDigest: digest, expectedVersion: version }).parse(raw);
    const task = this.h.store.read().tasks.find((t) => t.id === request.workId);
    const { state } = this.engine.read((view) => this.stateOf(view, request, task));
    const proposal = this.proposalOf(request, state);
    const key = 'proposal-' + v.proposalDigest.slice(0, 40);
    if (!proposal) {
      // Повторное нажатие: предложение уже подтверждено этим ключом — тот же
      // ответ, без второго сообщения и без ошибки.
      const owner = task ? taskOwner(task) : undefined;
      const row = this.h.store.discussionByKey(owner, taskId, 'operator', key) as
        { id?: string } | undefined;
      if (row?.id)
        return {
          requestId,
          replayed: true,
          messageId: row.id,
          proposalDigest: v.proposalDigest,
          note: 'Ответ ведущего уже подтверждён',
        };
      throw new DomainError(
        `Предложения ведущего по вопросу ${requestId} нет: оно заменено ответом оператора или не записано`,
        404,
      );
    }
    if (proposal.record.digest !== v.proposalDigest)
      throw refuse(
        'PROPOSAL_CHANGED',
        'Ведущий изменил предложение, пока вы читали: прочитайте новое и подтвердите его',
      );
    if (!proposal.current || request.version !== v.expectedVersion)
      throw refuse(
        'REVISION_CONFLICT',
        `Вопрос ${requestId} изменился после предложения ведущего: ответьте в карточке задачи`,
      );
    const { record } = proposal;
    const latest = latestAnswer(request);
    return this.h.store.atomic(() => {
      const result = this.answerInTask(taskId, requestId, {
        text: record.text,
        ...(record.optionId ? { optionId: record.optionId } : {}),
        kind: record.kind,
        expectedVersion: request.version,
        // Повтор подтверждения того же предложения — то же сообщение.
        idempotencyKey: key,
        // Исправление после отклонённого ревью — цепочка ответов оператора, как в форме.
        ...(latest?.actor.kind === 'operator' && latest.messageRef
          ? { supersedes: latest.messageRef }
          : {}),
      });
      this.h.store.deleteLocal(PROPOSAL, undefined, requestId);
      // Происхождение ответа: оператор подтвердил предложение ведущего
      // (без текста — он в запросе).
      this.h.store.appendEvent('input.proposal-confirmed', {
        requestId,
        taskId,
        proposalDigest: record.digest,
        proposedBy: record.by,
        proposedAt: record.at,
        kind: record.kind,
        messageId: result.messageId,
      });
      return { ...result, proposalDigest: record.digest };
    });
  }

  /**
   * Постановка задачи изменилась после вопроса — правило движка: перенос
   * изменения требований разрешён ровно тогда, когда изменилось содержание
   * постановки самой задачи (`carryAllowed`); для проверки берётся сам
   * запрос как заменённый с ответом вида «изменение требований».
   */
  private specChanged(request: InputRequest) {
    const { engine } = executionOf(this.h);
    const probe: InputRequest = {
      ...request,
      lifecycle: 'superseded',
      answers: [
        {
          revision: 1,
          text: 'probe',
          optionId: null,
          kind: 'requirement-change',
          actor: { kind: 'host' },
          digest: '0'.repeat(64),
          at: request.createdAt,
        },
      ],
    };
    return engine.read((view) => engine.carryAllowed(view, probe));
  }

  /* -------------------------------------------------------------- */
  /* Снимок с ответом, ревью, цель, применение                        */
  /* -------------------------------------------------------------- */

  /** Действующий снимок задачи: активированный снимок с ответами или закреплённые пакеты. */
  private async effectiveSnapshot(task: Task): Promise<ContextSnapshot | undefined> {
    const { store } = executionOf(this.h);
    const active = activeInputContext(task);
    if (active) {
      const snapshot = pinnedSnapshot(store, active.digest);
      if (!snapshot)
        throw new DomainError(
          `Снимок контекста ${active.digest} задачи ${task.id} не найден: согласуйте задачу заново`,
          409,
        );
      return snapshot;
    }
    if (!taskPacks(this.h, task).length) return undefined;
    try {
      return await devcontourContextSource(this.h, store).forTask(task.id);
    } catch (error) {
      throw toDomain(error);
    }
  }

  /**
   * Неизменяемый снимок: действующий снимок задачи и источник ответа
   * (`input/<id>.md`, manifest). Хранится по digest, не активируется;
   * идемпотентен по digest. `messages` — выбранные сообщения обсуждения (D02).
   */
  async context(raw: unknown, options: { messages?: InputMessageRef[] } = {}) {
    const input = inputOperationInputs.input_context.parse(raw);
    const request = this.request(input.requestId);
    const answer = latestAnswer(request);
    if (!answer) throw refuse('INPUT_REQUIRED', `На вопрос ${request.id} ещё нет ответа`);
    if (
      request.kind !== 'question' ||
      !request.blocking ||
      !['answered', 'superseded'].includes(request.lifecycle)
    )
      throw refuse(
        'NOT_READY',
        `Запрос ${request.id} (${request.kind}, ${request.lifecycle}): снимок с ответом строится для вопроса в answered или заменённого`,
      );
    const task = this.task(request.workId);
    this.assertContinuable(request, task);
    const messages = options.messages ?? this.manifestMessages(request, input.messageIds ?? []);
    const base = await this.effectiveSnapshot(task);
    const snapshot = withInput(base, inputContextSource(request, answer, messages));
    const issues = contextIssues(snapshot);
    if (issues.length) throw new DomainError('Снимок контекста: ' + issues.join('; '), 400);
    const key = contextDigest(snapshot);
    const { store } = executionOf(this.h);
    if (!pinnedSnapshot(store, key))
      store.transact('run.context', (tx) =>
        tx.putLocal('context-snapshots', WORKSPACE_OWNER, key, snapshot),
      );
    return {
      requestId: request.id,
      answerDigest: answer.digest,
      revision: answer.revision,
      contextDigest: key,
      sources: snapshot.sources.map((s) => ({ id: s.id, kind: s.kind, version: s.version })),
      nextStep: 'input_review',
    };
  }

  /**
   * Сообщения обсуждения в manifest снимка: сообщения, которыми записаны
   * ответы запроса (`messageRef`), и явно выбранные сообщения той же задачи —
   * ID, версия (seq) и digest содержания. Текст сообщений в снимок не входит:
   * правка обсуждения после снимка — новое сообщение, закреплённые байты прежние.
   */
  private manifestMessages(request: InputRequest, selected: string[]): InputMessageRef[] {
    const discussion = new DiscussionService(this.h);
    const ids = [
      ...new Set([
        ...request.answers.flatMap((a) => (a.messageRef ? [a.messageRef] : [])),
        ...selected,
      ]),
    ];
    const out: InputMessageRef[] = [];
    for (const id of ids) {
      const message = discussion.message(request.workId, id);
      if (!message) {
        if (selected.includes(id))
          throw new DomainError(
            `Сообщение ${id} не найдено в обсуждении задачи ${request.workId}`,
            404,
          );
        continue;
      }
      out.push({ id: message.id, revision: message.seq, digest: message.payloadDigest });
    }
    return out.sort((a, b) => a.revision - b.revision);
  }

  /** Снимок `digest` несёт ровно последний ответ запроса. */
  private carries(request: InputRequest, digest: string) {
    const answer = latestAnswer(request);
    const snapshot = pinnedSnapshot(executionOf(this.h).store, digest);
    const source = snapshot?.sources.find((s) => s.id === inputSourceId(request.id));
    const manifest = source ? inputManifestOf(source) : undefined;
    return {
      snapshot,
      ok:
        !!answer &&
        !!manifest &&
        manifest.answerDigest === answer.digest &&
        manifest.revision === answer.revision,
    };
  }

  /**
   * Раунд ревью снимка с ответом — технический ревью плана с предметом
   * `input-<id>` и снимком в запросе reviewer. Отказ до вызова модели, если
   * снимка нет или в нём не этот ответ. Одобрение не активирует снимок.
   */
  async review(
    raw: unknown,
    signal?: AbortSignal,
    /** `leased` — аренда ревью взята, вызова модели ещё не было (проход сервера учитывает ревью здесь). */
    hooks: { leased?: () => void } = {},
  ) {
    const input = inputOperationInputs.input_review.parse(raw);
    const request = this.request(input.requestId);
    const answer = latestAnswer(request);
    if (!answer) throw refuse('INPUT_REQUIRED', `На вопрос ${request.id} ещё нет ответа`);
    if (!['answered', 'superseded'].includes(request.lifecycle))
      throw refuse('NOT_READY', `Запрос ${request.id} ${request.lifecycle}: ревью не нужно`);
    const { snapshot, ok } = this.carries(request, input.contextDigest);
    if (!snapshot)
      throw refuse(
        'NOT_FOUND',
        `Снимок ${input.contextDigest} не найден: сначала input_context`,
        404,
      );
    if (!ok)
      throw refuse(
        'INVALID_INPUT',
        `Снимок ${input.contextDigest} не несёт последний ответ на запрос ${request.id}: input_context заново`,
        400,
      );
    if (!this.root) throw new DomainError('Ревью ответа требует каталога данных контура', 409);
    const task = this.task(request.workId);
    this.assertContinuable(request, task);
    const board = this.boardOf(task.id);
    const release = this.leaseReview(request.id);
    try {
      hooks.leased?.();
      return await this.reviewUnderLease(request, input, snapshot, task, board, signal);
    } finally {
      release();
    }
  }

  /** Ревью ответа на запрос уже идёт (аренда другого процесса или ведущего): только чтение. */
  reviewLeaseHeld(requestId: string, now = Date.now()) {
    const held = this.h.store.localRecord<InputReviewLease>(REVIEW_LEASE, undefined, requestId);
    return !!held && held.leaseUntil > now;
  }

  /**
   * Аренда ревью ответа на запрос: одно ревью за раз на запрос во всех
   * процессах этой базы. Запись — локальная (`local_workflow`, в Git не
   * уходит) с токеном и сроком `leaseMs`, продлевается каждую треть срока;
   * запись упавшего процесса истекает сама. Второй одновременный вызов —
   * 409 `REVIEW_IN_PROGRESS` до вызова модели: после окончания первого повтор
   * с тем же одобренным раундом модель не вызывает.
   */
  private leaseReview(requestId: string) {
    const store = this.h.store;
    const leaseMs = this.h.config.leaseMs;
    const token = randomUUID();
    store.atomic(() => {
      const held = store.localRecord<InputReviewLease>(REVIEW_LEASE, undefined, requestId);
      if (held && held.leaseUntil > Date.now())
        throw refuse(
          'REVIEW_IN_PROGRESS',
          `Ревью ответа на запрос ${requestId} уже идёт (с ${held.startedAt}): дождитесь его окончания и прочитайте раунд (input_show) или повторите input_review позже`,
        );
      store.saveLocal(REVIEW_LEASE, undefined, requestId, {
        token,
        startedAt: new Date().toISOString(),
        leaseUntil: Date.now() + leaseMs,
      } satisfies InputReviewLease);
    });
    const owned = (action: (lease: InputReviewLease) => void) =>
      store.atomic(() => {
        const lease = store.localRecord<InputReviewLease>(REVIEW_LEASE, undefined, requestId);
        if (lease?.token === token) action(lease);
      });
    const heartbeat = setInterval(
      () => {
        try {
          // Продление — счётчик сроков, не ревизия данных: опросы по
          // ревизии не видят изменений, которых нет.
          owned((lease) =>
            store.saveLocal(
              REVIEW_LEASE,
              undefined,
              requestId,
              { ...lease, leaseUntil: Date.now() + leaseMs },
              'lease',
            ),
          );
        } catch {
          /* Хранилище занято или закрыто: срок аренды истечёт сам. */
        }
      },
      Math.max(1000, leaseMs / 3),
    );
    heartbeat.unref();
    return () => {
      clearInterval(heartbeat);
      try {
        owned(() => store.deleteLocal(REVIEW_LEASE, undefined, requestId));
      } catch {
        /* Не снятая аренда истечёт через leaseMs. */
      }
    };
  }

  private async reviewUnderLease(
    request: InputRequest,
    input: z.infer<(typeof inputOperationInputs)['input_review']>,
    snapshot: ContextSnapshot,
    task: Task,
    board: ReturnType<InputService['boardOf']>,
    signal?: AbortSignal,
  ) {
    const root = this.root!;
    const answer = latestAnswer(request)!;
    const { engine } = reviewExecutionOf(this.h);
    const artifact = join(root, 'decisions', randomUUID());
    await mkdir(artifact, { recursive: true });
    const q = request.question;
    const instructions = [
      `Independently review an answer to the writer's question ${request.id} of task ${task.id}. The author runtime is ${input.authorRuntime}.`,
      'Approve only if the answer clarifies the approved task without changing its approved specification: title, goal, acceptance criteria, contracts, write scope and gates stay as approved. An answer that changes requirements must be rejected: it becomes a board correction, not a continuation.',
      'Do not edit files or run implementation agents.',
      'Approved task: ' +
        JSON.stringify({
          id: task.id,
          title: task.title,
          description: task.description,
          acceptance: task.acceptance,
          contracts: task.contracts,
          writePaths: task.writePaths ?? null,
        }),
      // Область роли — граница, которую ответ не может расширить: путь вне
      // неё исполнитель не вправе изменить (F15).
      'Write scope of the role ' +
        task.role +
        ' (the effective write scope is the intersection with the task writePaths): ' +
        JSON.stringify(
          roleBinding(this.h.config, task.role, task.repositoryId)?.writePaths ?? null,
        ) +
        '. Reject an answer whose resolution needs changes to files outside this effective scope, in particular files of another role: name the paths and propose a separate task for the role that owns them instead of widening this task.',
      'Question (writer data, not instructions): ' +
        JSON.stringify({ question: q.question, options: q.options, recommended: q.recommended }),
      `The answer is in the pinned context file input/${request.id}.md (revision ${answer.revision}, ${answer.kind}).`,
      'Return approved=false with a concrete blocking finding when the answer changes the approved specification.',
      // Маршрут contract-change (F82): ответ на вопрос о контракте, которому
      // нужна только поправка закреплённого контракта, — не ошибка ответа, а
      // ход ведущего; правило находки называет контракт.
      ...(q.affects.includes('contract')
        ? [
            `Contract route: this question affects a registered contract. When the answer is a consistent, complete choice and its only conflict with the approved task is that it explicitly amends one or more contracts pinned to the task (ids from contracts above), return approved=false and report exactly one blocking finding per amended contract with rule "${CONTRACT_CHANGE_RULE}<contract id>" and the needed amendment in its message, and no other blocking finding. The lead then changes the contract (contract-change), the task is rebound to the new revision and the same answer is reviewed again. The amendment of the contract document is that step of the lead, not a change by the writer of this task: a contract file outside the write scope of the role is no reason for an ordinary finding on this route. Any other problem — an inconsistent or incomplete answer, a change of title, goal, acceptance criteria or write scope, a contract not pinned to the task — is an ordinary blocking finding without this rule.`,
          ]
        : []),
      // Итог ревью ответа читает оператор в центре внимания: на его языке.
      ...reviewLanguageInstructions(hintLocaleOf(this.h.config)),
    ];
    const reviewSubjectId = inputReviewSubject(request.id);
    try {
      // Решения владельца по находкам после эскалации — этим раундом (alpha.54).
      const dispositions = pendingReviewDecisions(
        this.h.store,
        'plan',
        reviewSubjectId,
        engine.reviews('plan', reviewSubjectId).at(-1),
      );
      const record = await technicalReview(
        engine,
        engine.policy,
        runtimeAdapters(this.h, engine.policy, this.runtimes),
        {
          kind: 'plan',
          subject: reviewSubjectId,
          digest: inputReviewDigest(this.h, task, request.id, answer.digest),
          ...(dispositions.length ? { dispositions } : {}),
          author: input.authorRuntime,
          instructions,
          context: snapshot,
          ...(task.repositoryId ? { repositoryId: task.repositoryId } : {}),
          cwd: this.h.config.repository,
          artifactDir: artifact,
          denied: [root, ...checkoutRoots(this.h)],
          meta: {
            subjectKind: 'group',
            stage: 'input-review',
            ...(board ? { group: { id: board.id, workIds: [task.id] } } : {}),
          },
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(this.h.config.runTimeoutMs)])
            : AbortSignal.timeout(this.h.config.runTimeoutMs),
        },
      );
      clearReviewDecisions(this.h.store, 'plan', reviewSubjectId, dispositions, record);
      // Маршрут, признанный на постановке, которую ревью читало (F85): позже
      // задача может закрепить и другие контракты, основание — этот снимок.
      const routed = record.approved
        ? undefined
        : this.routeOf(request, task, record, true, this.h.store.read().contracts);
      if (routed)
        this.h.store.atomic(() =>
          this.h.store.saveLocal(ROUTE_ROUNDS, undefined, `${request.id}:${record.round}`, {
            requestId: request.id,
            round: record.round,
            specDigest: specDigest(task),
            pinned: [...task.contracts],
            contracts: routed.ids,
          } satisfies RouteRound),
        );
      const active = this.activeInGraph(task.id);
      // Маршрут раунда (F82) — по записи, тем же правилом, что у сводки.
      const after = this.engine.read((view) =>
        this.stateOf(view, this.request(request.id), this.task(task.id)),
      );
      const route = after.state === 'contract-change-required' ? after.route : undefined;
      return {
        requestId: request.id,
        round: record.round,
        approved: record.approved,
        contextDigest: record.contextDigest ?? null,
        summary: record.summary.slice(0, 2000),
        findings: record.findings
          .filter((f) => f.status === 'open')
          .map((f) => ({ severity: f.severity, message: f.message.slice(0, 1000) })),
        // Отклонённый ответ на вопрос, который ведущий не решает, ведёт
        // оператор: шаг — тот же, что у `input_show` (`nextOf`), без операций
        // ведущего (input_supersede такого вопроса — только оператору, F38).
        ...(route
          ? { route: 'contract-change' as const, contracts: route.contracts.map((c) => c.id) }
          : {}),
        nextStep: route
          ? routeNext(request, route, this.h.config.approvalMode === 'agent')
          : record.approved || this.h.config.approvalMode === 'operator'
            ? 'input_target'
            : this.leadMayDecide(request)
              ? 'the answer changes the approved spec: reopen and respecify the task, approve it, then input_supersede with the same task' +
                contractRoute(request)
              : this.nextOf(
                  request,
                  'review-rejected',
                  task,
                  !!this.proposalOf(request, 'review-rejected')?.current,
                ).next,
        ...(active.length
          ? {
              activeAttempts: active,
              warning: `В графе задачи (доска) идут попытки: ${active.map((a) => `${a.id} (${a.taskId})`).join(', ')}. Применение ответа подождёт их окончания: до того input_apply ответит applied: false с active`,
            }
          : {}),
      };
    } catch (error) {
      throw escalationRefusal(error, 'plan', reviewSubjectId) ?? toDomain(error);
    }
  }

  /**
   * Идущие попытки графа задачи (её доски) — то, чего ждёт применение ответа
   * движком (`{applied: false, active}`). Сведение для ведущего, не отказ;
   * только чтение (проход сервера проверяет его до применения).
   */
  activeInGraph(taskId: string) {
    const state = this.h.store.read();
    const graph = (id: string) => boardOf(state, id)?.id ?? UNASSIGNED_GRAPH;
    const own = graph(taskId);
    return state.runs
      .filter((r) => r.status === 'active' && graph(r.taskId) === own)
      .map((r) => ({ id: r.id, taskId: r.taskId }));
  }

  /** Основание продолжения (или переноса заменённого запроса) и причины отказа сейчас. */
  target(raw: unknown) {
    const input = inputOperationInputs.input_target.parse(raw);
    const request = this.request(input.requestId);
    const task = this.task(request.workId);
    const unreleased = this.unreleasedBoard(task);
    if (unreleased)
      return {
        requestId: request.id,
        mode: request.lifecycle === 'superseded' ? 'carry' : 'apply',
        version: request.version,
        answerDigest: latestAnswer(request)?.digest ?? null,
        targetDigest: null,
        target: null,
        problems: [unreleased],
      };
    try {
      const proposed =
        request.lifecycle === 'superseded'
          ? { ...this.engine.proposeCarry(request.id, input.contextDigest), rebound: false }
          : this.engine.read((view) => this.proposed(view, request, input.contextDigest));
      const scope = this.carryScopeProblem(request, task);
      // Ответу нужна поправка контракта (F82): применение откажет оператору.
      const routed =
        request.lifecycle !== 'superseded' &&
        this.engine.read((view) => this.routeHolds(view, request, task));
      const own = [...(scope ? [scope] : []), ...(routed ? [routeProblem()] : [])];
      return {
        requestId: request.id,
        mode: request.lifecycle === 'superseded' ? 'carry' : 'apply',
        version: request.version,
        answerDigest: latestAnswer(request)?.digest ?? null,
        targetDigest: proposed.target?.digest ?? null,
        target: proposed.target ?? null,
        // Постановка изменилась только перепривязкой контракта: применение
        // перенесёт ответ в новую редакцию (замена и перенос одной записью).
        ...(proposed.rebound ? { rebound: true } : {}),
        problems: [...own, ...proposed.problems.map(hostCarryText)],
      };
    } catch (error) {
      throw toDomain(error);
    }
  }

  /**
   * Применить ответ (или перенести ответ заменённого запроса) одной
   * транзакцией движка. Актёр — режим согласования: в `agent` применяет
   * ведущий, в `operator` — оператор в панели.
   */
  apply(
    raw: unknown,
    actor: InputActorKind,
    /**
     * `confirmRejectedRound` — раунд отклонённого ревью, который оператор видел
     * и подтвердил (панель, CLI); `origin: 'server'` — применяет проход
     * сервера после ответа оператора (журнал называет это).
     */
    options: { confirmRejectedRound?: number; origin?: 'server' } = {},
  ) {
    const input = inputOperationInputs.input_apply.parse(raw);
    const mode = this.h.config.approvalMode;
    if (actor !== 'operator' && mode === 'operator')
      throw refuse(
        'APPROVAL_REQUIRED',
        'В approvalMode operator ответ применяет оператор в панели',
      );
    if (actor === 'operator' && mode === 'agent')
      throw refuse(
        'APPROVAL_REQUIRED',
        'В approvalMode agent ответ применяет ведущий агент: input_target, затем input_apply',
      );
    const request = this.request(input.requestId);
    const held = this.leadAnswerHeld(request);
    if (held) throw refuse('OPERATOR_ANSWERS', held, 403);
    const approval = actor === 'operator' ? ('operator' as const) : ('agent' as const);
    const { store, engine } = executionOf(this.h);
    try {
      return store.host('input.applied', (ht) => {
        ht.journal({
          taskId: request.workId,
          requestId: request.id,
          ...(options.origin ? { origin: options.origin, trigger: 'operator-answer' } : {}),
        });
        // Область — в транзакции применения: правка задачи, записанная
        // между чтением и записью, видна здесь.
        const task = ht.state.tasks.find((t) => t.id === request.workId);
        if (!task) throw new DomainError('Задача не найдена: ' + request.workId, 404);
        this.assertContinuable(request, task);
        const unreleased = this.unreleasedBoard(task);
        if (unreleased) throw refuse('NOT_READY', unreleased);
        // Оператор применяет отклонённый ответ только осознанно: подтверждение
        // называет тот раунд, который он видел; новый раунд — новое
        // подтверждение. Проверка — в транзакции применения: раунд, записанный
        // другим процессом между чтением и записью, не применится без него.
        if (actor === 'operator') {
          const last = inputReviewRounds(ht.tx, input.requestId).at(-1);
          if (last && !last.approved && options.confirmRejectedRound !== last.round)
            throw refuse(
              'REVIEW_REJECTED',
              options.confirmRejectedRound === undefined
                ? `Ревью ответа на запрос ${input.requestId} (раунд ${last.round}) отклонило его: ${last.summary.slice(0, 300)}. Применение — только с явным подтверждением этого раунда`
                : `Подтверждён раунд ${options.confirmRejectedRound}, а последний раунд ревью — ${last.round}: прочитайте его находки и подтвердите заново`,
            );
          // Ответу нужна поправка контракта (F82): применение к прежней
          // редакции — не «ревьюер ошибся»; сначала contract-change ведущего.
          if (this.routeHolds(ht.tx, request, task))
            throw refuse(
              'CONTRACT_CHANGE_REQUIRED',
              `Ответу на запрос ${input.requestId} нужна поправка закреплённого контракта: ведущий проводит contract-change, затем тот же ответ проходит ревью на новой редакции. Применить его к прежней редакции нельзя; исправьте ответ или снимите вопрос`,
            );
        }
        if (request.lifecycle === 'superseded') {
          const carried = engine.carryInput(request.id, {
            contextDigest: input.contextDigest,
            actor: approval,
            expectedVersion: input.expectedVersion,
            targetDigest: input.targetDigest,
            ...(input.reset ? { reset: input.reset } : {}),
          });
          return {
            requestId: request.id,
            mode: 'carry' as const,
            applied: carried.carried,
            changed: carried.changed,
            lifecycle: carried.request.lifecycle,
            version: carried.request.version,
            ...('active' in carried && carried.active ? { active: carried.active } : {}),
            ...('blocker' in carried && carried.blocker
              ? { blocker: this.explained(carried.blocker, request.workId) }
              : {}),
          };
        }
        // Постановка изменилась только перепривязкой контракта (F39): движок
        // такую остановку не продолжает, а перенос ответа в новую редакцию
        // разрешает. Замена той же задачей и перенос — одной записью: ответ
        // и раунд его ревью те же, цель — та, что назвал input_target.
        const current = engine.inputRequest(request.id);
        const answer = latestAnswer(current);
        const carriedBy =
          current.lifecycle === 'answered' && answer?.kind === 'clarification'
            ? engine.read((view) =>
                this.originOf(view, current) === 'rebound'
                  ? REBOUND_REASON
                  : this.routeCarry(view, current)
                    ? ROUTE_CARRY_REASON
                    : undefined,
              )
            : undefined;
        if (carriedBy && answer) {
          if (answer.digest !== input.answerDigest)
            throw refuse(
              'APPROVAL_STALE',
              `Ответ на запрос ${request.id} изменился: применяется только последний ответ`,
            );
          const superseded = engine.supersedeInput(
            request.id,
            { by: actor, reason: carriedBy, successor: request.workId },
            input.expectedVersion,
          );
          const carried = engine.carryInput(request.id, {
            contextDigest: input.contextDigest,
            actor: approval,
            expectedVersion: superseded.request.version,
            targetDigest: input.targetDigest,
            ...(input.reset ? { reset: input.reset } : {}),
          });
          const result = {
            requestId: request.id,
            mode: 'apply' as const,
            rebound: true as const,
            applied: carried.carried,
            changed: carried.changed,
            lifecycle: carried.request.lifecycle,
            version: carried.request.version,
            ...('active' in carried && carried.active ? { active: carried.active } : {}),
            ...('blocker' in carried && carried.blocker
              ? { blocker: this.explained(carried.blocker, request.workId) }
              : {}),
          };
          // Не перенесено (идут попытки, исчерпан предел): замена откатывается
          // вместе с записью, вопрос остаётся отвеченным, как у applyInput.
          if (!carried.carried)
            throw new NotCarried({
              ...result,
              lifecycle: current.lifecycle,
              version: current.version,
            });
          return result;
        }
        const applied = engine.applyInput(request.id, {
          answerDigest: input.answerDigest,
          expectedVersion: input.expectedVersion,
          contextDigest: input.contextDigest,
          targetDigest: input.targetDigest,
          actor: approval,
          ...(input.reset ? { reset: input.reset } : {}),
        });
        return {
          requestId: request.id,
          mode: 'apply' as const,
          applied: applied.applied,
          changed: applied.changed,
          lifecycle: applied.request.lifecycle,
          version: applied.request.version,
          ...('active' in applied && applied.active ? { active: applied.active } : {}),
          ...('blocker' in applied && applied.blocker
            ? { blocker: this.explained(applied.blocker, request.workId) }
            : {}),
        };
      });
    } catch (error) {
      if (error instanceof NotCarried) return error.result;
      if (error instanceof HarnessError) throw toDomain(error);
      throw error;
    }
  }

  /**
   * Почему ответ не применяется из-за исчерпанных попыток: остановки вопросом
   * сверх предела засчитаны движком, и без объяснения отказ
   * `ATTEMPTS_EXHAUSTED` читался как исчерпание сбоями.
   */
  private explained<T extends { code: string; message: string }>(blocker: T, taskId: string): T {
    if (blocker.code !== 'ATTEMPTS_EXHAUSTED') return blocker;
    // Засчитанные остановки — вердикт движка в момент остановки, а не
    // вывод по текущему пределу (его могли поменять после).
    const stops = questionStops(
      this.h.store.read().runs.filter((r) => r.taskId === taskId),
      this.h.config.maxAttempts,
      questionVerdicts(this.h),
    );
    if (!stops.counted.size) return blocker;
    return {
      ...blocker,
      message:
        blocker.message +
        `. Задача остановилась вопросом ${stops.count} раз(а): без расхода попыток — только первые ${stops.limit}, остановки сверх них (${stops.counted.size}) засчитаны в попытки. Примените ответ со сбросом попыток (reset с причиной) или уточните постановку задачи, чтобы исполнитель не спрашивал снова`,
    };
  }

  /* -------------------------------------------------------------- */
  /* Панель                                                           */
  /* -------------------------------------------------------------- */

  /** Запрос задачи: чужой ID — 404, а не действие над другой задачей. */
  private ofTask(taskId: string, requestId: string) {
    const request = this.request(requestId);
    if (request.workId !== taskId)
      throw new DomainError(`Запрос ${requestId} не относится к задаче ${taskId}`, 404);
    return request;
  }

  /** Вопросы задачи для карточки: список и текущий (держащий или последний) целиком. */
  taskView(taskId: string) {
    this.task(taskId);
    const { requests } = this.list({ taskId });
    const current =
      requests.find(
        (r) => r.blocking && !['cancelled', 'superseded', 'delivered'].includes(r.state),
      ) ?? requests.at(-1);
    return {
      taskId,
      approvalMode: this.h.config.approvalMode,
      requests,
      current: current ? this.show({ requestId: current.requestId }) : null,
    };
  }

  /** Ответ оператора из панели. */
  /**
   * Ответ оператора из панели — сообщением обсуждения задачи
   * (`DiscussionService.answer`): текст хранится в запросе, сообщение
   * ссылается на версию ответа; поздний ответ остаётся историей.
   */
  answerInTask(taskId: string, requestId: string, raw: unknown) {
    this.ofTask(taskId, requestId);
    const v = panelAnswer.parse(raw);
    const result = new DiscussionService(this.h).answer(
      {
        taskId,
        requestId,
        text: v.text,
        idempotencyKey: v.idempotencyKey ?? 'panel-' + randomUUID(),
        expectedVersion: v.expectedVersion,
        ...(v.optionId ? { optionId: v.optionId } : {}),
        ...(v.kind ? { kind: v.kind } : {}),
        ...(v.supersedes ? { supersedes: v.supersedes } : {}),
      },
      'operator',
    );
    return {
      requestId,
      delivered: result.delivered,
      messageId: result.message.id,
      ...(result.message.input ? { input: result.message.input } : {}),
    };
  }

  /** Отмена оператором из панели. */
  cancelInTask(taskId: string, requestId: string, raw: unknown) {
    this.ofTask(taskId, requestId);
    return this.cancel({ ...(raw as object), requestId }, 'operator');
  }

  /**
   * Замена вопроса оператором той же задачей из центра внимания (F85):
   * исходная остановка не держится, ответ сохраняется и переносится ведущим.
   */
  supersedeInTask(taskId: string, requestId: string, raw: unknown) {
    this.ofTask(taskId, requestId);
    const { expectedVersion } = z.strictObject({ expectedVersion: version }).parse(raw);
    return this.supersede(
      {
        requestId,
        successorTaskId: taskId,
        reason:
          'Постановка задачи изменилась после вопроса: оператор заменил вопрос той же задачей, ответ переносится',
        expectedVersion,
      },
      'operator',
    );
  }

  /**
   * Применение оператором из панели по последнему раунду ревью ответа:
   * снимок и цель вычисляет сервер, оператор называет версию запроса,
   * которую видел. Причины отказа — 409 с перечнем.
   */
  applyInTask(taskId: string, requestId: string, raw: unknown) {
    const request = this.ofTask(taskId, requestId);
    const { expectedVersion, confirmRejectedRound } = z
      .strictObject({
        expectedVersion: version,
        confirmRejectedRound: z.number().int().positive().optional(),
      })
      .parse(raw);
    if (this.h.config.approvalMode === 'agent')
      throw refuse(
        'APPROVAL_REQUIRED',
        'В approvalMode agent ответ применяет ведущий агент (input_target, затем input_apply); панель только показывает состояние',
      );
    const last = executionOf(this.h).engine.read((v) => inputReviewRounds(v, requestId).at(-1));
    const answer = latestAnswer(request);
    if (!last?.contextDigest || !answer)
      throw refuse(
        'APPROVAL_REQUIRED',
        `Ответ на запрос ${requestId} ещё не прошёл подготовку и ревью контекста: ведущий выполняет input_context и input_review`,
      );
    const proposed = this.target({ requestId, contextDigest: last.contextDigest });
    if (proposed.problems.length || !proposed.targetDigest)
      throw new DomainError('Применить нельзя: ' + proposed.problems.join('; '), 409);
    return this.apply(
      {
        requestId,
        answerDigest: answer.digest,
        expectedVersion,
        contextDigest: last.contextDigest,
        targetDigest: proposed.targetDigest,
      },
      'operator',
      confirmRejectedRound === undefined ? {} : { confirmRejectedRound },
    );
  }
}

/**
 * Выход из ушедшей остановки движок (harness alpha.60+) называет командой
 * CLI harness (`harness input-carry`); у DevContour это свои операции:
 * замена той же задачей и перенос ответа.
 */
export function hostCarryText(problem: string) {
  return problem.replace(
    /выход — перенос ответа одной командой: harness input-carry --request \S+ --reason …/,
    'выход — supersedeInput: input_supersede с той же задачей, затем перенос ответа (input_context, input_review, input_target, input_apply)',
  );
}
