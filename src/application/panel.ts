import { notApplicableSummary, type NotApplicableSummary } from '../core/evidence-verdict.ts';
import { join, resolve } from 'node:path';
import { InputService, inputHolds, questionVerdicts, stopQuestions } from './input.ts';
import type { ResumeView } from './input-resume.ts';
import { z } from 'zod';
import type { DevContour } from '../core/service.ts';
import { loadedDigest, specDigest } from '../core/service.ts';
import {
  DomainError,
  type Board,
  type ChangeSet,
  type DevContourState,
  type Evidence,
  type Run,
  type Task,
} from '../core/model.ts';
import type { Delivery } from '../core/integrations.ts';
import { clipDeep, type InputQuestion, type PropertyRecovery } from 'devcontour-harness';
import { blockers, readyTasks } from '../core/graph.ts';
import { modelRuntimes, repositories } from '../core/repositories.ts';
import { boardPhase, runLiveness, type RunLiveness } from '../core/work-status.ts';
import { queueStopOf, quietOperations } from './queue-stop.ts';
import { LeadWorkflow } from '../core/lead-workflow.ts';
import { taskProgress } from './context.ts';
import { checksSummary } from './checks.ts';
import { DIAGNOSTIC, SHORT, clip, short } from './bounded.ts';
import { assumptionLines } from './assumptions.ts';
import { questionStops } from '../core/input-labels.ts';
import { workspaceDeclares } from '../runner/budget-doctor.ts';
import { configApplyKeys, reconfigureSlotBusy } from '../runner/reconfigure.ts';
import { loadConfig } from '../runner/config.ts';
import { ProjectionCache } from './projection-cache.ts';
import { createHash } from 'node:crypto';

/**
 * Проекции панели. Периодический опрос получает ограниченную сводку: строки
 * досок, задачи выбранной доски, активные и последние попытки компактными
 * строками, компактные ChangeSet и контракты. Тела истории — evidence, логи,
 * findings, patch, снимки задач проверок, история восстановлений — только по
 * запросу деталей, страницами. Ответ не растёт с числом завершённых попыток,
 * проверок и событий.
 */

/** Сколько находок попытки ревью приходит сразу; остальные — страницами. */
const FINDINGS = 20;
/** Сколько последних записей истории эпизода восстановления приходит сразу. */
const RECOVERY_HISTORY = 20;
/** Хвост лога в деталях попытки. */
const LOG_TAIL = 4000;
const tail = (text: string) => (text.length > LOG_TAIL ? '…' + text.slice(-LOG_TAIL) : text);

/**
 * Без токенов владения на любой глубине: они не для панели. Общая операция
 * harness без усечения строк (`clipDeep` с бесконечным пределом).
 */
const withoutTokens = <T>(value: T): T => clipDeep(value, Infinity);

/**
 * Данные события для деталей журнала: только верхнеуровневые скаляры с
 * ограниченным текстом. Вложенные тела (контракт, evidence, снимки проверок)
 * событий не покидают — у них свои детали.
 */
function eventData(data: unknown): Record<string, string | number | boolean | null> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>).slice(0, 20)) {
    if (key === 'token') continue;
    // Длинная строка — тело (контракт, лог, вывод): вместо неё только длина.
    if (typeof value === 'string')
      out[key] = value.length <= 120 ? value : `[текст ${value.length} знаков]`;
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null)
      out[key] = value;
  }
  return out;
}

export type PanelEvidence = Pick<Evidence, 'id' | 'gate' | 'phase' | 'kind' | 'passed'> & {
  summary: string;
  /** Условный gate не исполнялся: шаблоны и сравненный diff (`kind: 'not-applicable'`). */
  notApplicable?: NotApplicableSummary;
  /** Запись интеграции взята из кандидата (`reusedEvidence`): gate не исполнялся. */
  reused?: true;
};
export type PanelRun = Pick<
  Run,
  | 'id'
  | 'taskId'
  | 'repositoryId'
  | 'attempt'
  | 'status'
  | 'phase'
  | 'startedAt'
  | 'finishedAt'
  | 'runtime'
  | 'reviewer'
  | 'model'
  | 'reviewerModel'
  | 'blocked'
  | 'reusedFrom'
  | 'failureKind'
  | 'environmentCause'
  | 'diagnosed'
  | 'interrupted'
> & {
  error?: string;
  boardId?: string;
  /** Попытка выдана с ответом на вопрос исполнителя: продолжение, а не повтор. */
  input?: { requestId: string };
  /** Последняя отметка стадии: с неё считается «сколько идёт фаза». */
  timings?: Run['timings'];
  /**
   * Идущая попытка без движения (обход зависаний controller): `quiet` или
   * `stalled`. Нет поля — попытка двигается или уже завершена. `idleMs` — на
   * момент построения сводки: пока попытка молчит, записей нет (heartbeat
   * растит только счётчик сроков), и опрос отвечает `unchanged`, поэтому
   * панель сама досчитывает простой от `lastMovementAt` своим тиком часов.
   */
  liveness?: RunLiveness;
  /** Последний результат каждой проверки на фазу — значки задачи. */
  evidence: PanelEvidence[];
};

function runLine(run: Run, boardId: string | undefined, now: number): PanelRun {
  const liveness = runLiveness(run, now);
  const latest = new Map<string, Evidence>();
  for (const e of run.evidence) latest.set(e.gate + e.phase, e);
  return {
    id: run.id,
    taskId: run.taskId,
    repositoryId: run.repositoryId,
    attempt: run.attempt,
    status: run.status,
    phase: run.phase,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    runtime: run.runtime,
    reviewer: run.reviewer,
    model: run.model,
    reviewerModel: run.reviewerModel,
    blocked: run.blocked,
    reusedFrom: run.reusedFrom,
    failureKind: run.failureKind,
    ...(run.environmentCause ? { environmentCause: run.environmentCause } : {}),
    ...(run.diagnosed ? { diagnosed: run.diagnosed } : {}),
    ...(run.interrupted ? { interrupted: run.interrupted } : {}),
    ...(run.input ? { input: { requestId: run.input.requestId } } : {}),
    error: short(run.error),
    boardId,
    ...(run.status === 'active' && run.timings ? { timings: run.timings.slice(-1) } : {}),
    ...(liveness ? { liveness } : {}),
    evidence: [...latest.values()].map((e) => ({
      id: e.id,
      gate: e.gate,
      phase: e.phase,
      kind: e.kind,
      passed: e.passed,
      summary: short(e.summary, 200) ?? '',
      ...(e.kind === 'not-applicable' && e.notApplicable
        ? { notApplicable: notApplicableSummary(e.notApplicable) }
        : {}),
      ...(e.reusedEvidence ? { reused: true as const } : {}),
    })),
  };
}

/**
 * Задача для панели: без истории восстановлений и тела receipt. Тексты плана
 * (название, описание, приёмка) — целиком: по ним редактируют задачу, и их
 * объём задаёт план, а не история. Диагностика отказа — ограничена.
 */
function uiTask(
  h: DevContour,
  state: DevContourState,
  t: Task,
  now: number,
  inputs: ReadonlyMap<string, string> = inputHolds(h),
  held: HeldInputs = heldInputs(h, inputs),
) {
  const { recoveryHistory: _history, sharedCompletion, failure, hold, recovery, ...rest } = t;
  return {
    ...rest,
    ...(failure !== undefined ? { failure: short(failure, DIAGNOSTIC) } : {}),
    ...(hold ? { hold: clip(hold) } : {}),
    ...(recovery
      ? {
          recovery: {
            ...clip(recovery),
            history: clip(recovery.history.slice(-5)),
            historyCount: recovery.history.length,
          },
        }
      : {}),
    ...(sharedCompletion
      ? {
          sharedCompletion: {
            ...sharedCompletion,
            receipt: {
              ...sharedCompletion.receipt,
              checks: [] as typeof sharedCompletion.receipt.checks,
            },
          },
        }
      : {}),
    recoveryCount: _history?.length ?? 0,
    specDigest: specDigest(t),
    // Вопрос держит задачу, а ответ уже ведёт сервер: доска называет фазу
    // прохода, а не «Ждёт ответа».
    ...inputResumeOf(inputs.get(t.id), held),
    blockers: blockers(t, state, inputs),
    progress: taskProgress(h, state, t, now),
    checks: clip(checksSummary(t)),
  };
}

/**
 * Ревизия без задач снимка (принятый снимок хранит полные копии задач) и с
 * причиной не длиннее `reason` знаков; целиком — `/api/boards/:id/revisions/:n`.
 */
function compactRevision(r: Board['revisions'][number], reason = DIAGNOSTIC) {
  return {
    ...r,
    reason: short(r.reason, reason)!,
    reasonTruncated: r.reason.length > reason,
    acceptance: r.acceptance && clip(r.acceptance, 200),
    ...(r.snapshot ? { snapshot: { ...r.snapshot, tasks: [] as Task[] } } : {}),
  };
}
/** Сколько последних ревизий выбранной доски входит в сводку; ранние — страницами. */
const RECENT_REVISIONS = 20;
function boardTasks(board: Board) {
  return new Set(board.revisions.flatMap((r) => r.taskIds));
}

/** Компактная строка доски: навигация и прогресс без списков задач. */
function boardLine(state: DevContourState, board: Board, running: Set<string>) {
  const ids = boardTasks(board);
  const own = state.tasks.filter((t) => ids.has(t.id));
  const live = own.filter((t) => t.status !== 'cancelled');
  const done = live.filter((t) => t.status === 'done').length;
  const inWork = live.filter((t) => t.activeRunId).length;
  return {
    id: board.id,
    title: board.title,
    description: board.description,
    scope: board.scope,
    repositoryId: board.repositoryId,
    // Строка доски — только текущая ревизия (номер и статус для навигации):
    // история ревизий, списки задач и снимки — только у выбранной доски.
    revisions: board.revisions
      .slice(-1)
      .map((r) => ({ ...compactRevision(r, SHORT), taskIds: [] as string[] })),
    revisionCount: board.revisions.length,
    taskCount: ids.size,
    phase: boardPhase(board, state.tasks),
    progress: live.length
      ? `${done} из ${live.length}` + (inWork ? ` · ${inWork} в работе` : '')
      : '',
    /** Доска, где вся работа отменена, — история, а не выбор. */
    live: own.length === 0 || live.length > 0,
    running: own.some((t) => running.has(t.id)),
  };
}
export type PanelBoard = ReturnType<typeof boardLine>;

/**
 * Проверка ChangeSet — перечисленными полями: без снимка задач, токена,
 * влияния и доказательства релиза; ошибка и отчёты гейтов ограничены, лог —
 * пустой в сводке и хвостом в деталях (целиком — `/evidence`).
 */
function verificationLine(v: ChangeSet['verifications'][number], logs: 'none' | 'tail') {
  return {
    id: v.id,
    status: v.status,
    startedAt: v.startedAt,
    finishedAt: v.finishedAt,
    policyDigest: v.policyDigest,
    specDigest: v.specDigest,
    manifestDigest: v.manifestDigest,
    manifest: v.manifest && clip(v.manifest, 200),
    boards: clip(v.boards, 200),
    error: short(v.error, DIAGNOSTIC),
    taskCount: v.tasks.length,
    evidence: v.evidence.slice(0, 50).map((e) => ({
      gate: short(e.gate, 200)!,
      passed: e.passed,
      exitCode: e.exitCode,
      digest: e.digest,
      command: clip(e.command, 200),
      summary: short(e.summary) ?? '',
      log: logs === 'none' ? '' : tail(e.log),
      artifactCount: e.artifacts.length,
    })),
  };
}
/** Поставка — перечисленными полями, без токена и срока; ошибка ограничена. */
function deliveryLine(d: Delivery) {
  return {
    id: d.id,
    verificationId: d.verificationId,
    manifestDigest: d.manifestDigest,
    policyDigest: d.policyDigest,
    status: d.status,
    startedAt: d.startedAt,
    finishedAt: d.finishedAt,
    error: short(d.error, DIAGNOSTIC),
    components: Object.fromEntries(
      Object.entries(d.components)
        .slice(0, 50)
        .map(([id, c]) => [
          id,
          {
            sha: c.sha,
            state: c.state,
            mr: c.mr,
            url: short(c.url, 500),
            mergedSha: c.mergedSha,
            checks: c.checks?.slice(0, 20).map((k) => ({
              name: short(k.name, 200)!,
              sha: k.sha,
              status: short(k.status, 100)!,
            })),
          },
        ]),
    ),
  };
}
/** ChangeSet — перечисленными полями: последняя проверка и её поставки. */
function changeSetLine(c: ChangeSet) {
  const last = c.verifications.at(-1);
  return {
    id: c.id,
    title: c.title,
    description: short(c.description, DIAGNOSTIC)!,
    /** Описание сокращено — целиком в деталях ChangeSet. */
    descriptionTruncated: c.description.length > DIAGNOSTIC,
    releaseId: c.releaseId,
    boardIds: c.boardIds,
    createdAt: c.createdAt,
    supersedes: c.supersedes,
    acceptance: c.acceptance && {
      at: c.acceptance.at,
      verificationId: c.acceptance.verificationId,
      digest: c.acceptance.digest,
      deliveryId: c.acceptance.deliveryId,
      approval: clip(c.acceptance.approval, 200),
    },
    verificationCount: c.verifications.length,
    verifications: last ? [verificationLine(last, 'none')] : [],
    deliveries: (c.deliveries ?? [])
      .filter((d) => d.verificationId === last?.id)
      .slice(-5)
      .map(deliveryLine),
  };
}

/**
 * Порог вопросов исполнителя для панели: действующее значение, объявлен ли
 * он в `workspace.json` (тогда маршрут `POST /api/config/input-policy`
 * отказывает 409 и панель показывает значение только для чтения), digest
 * действующей конфигурации — ожидаемый digest правки, — занятый слот запроса
 * применения (то же правило, что у маршрута: пока он занят, правка получила
 * бы 409) и расхождение config.json с действующей конфигурацией (маршрут
 * сверяет файл: правка с digest действующей тоже получила бы 409).
 */
export function inputPolicyView(h: DevContour, state: Readonly<DevContourState>, root: string) {
  const request = state.reconfigure;
  return {
    inputPolicy: h.config.inputPolicy ?? null,
    inputPolicyDeclared: workspaceDeclares(h.config, 'inputPolicy'),
    configDigest: h.configDigest,
    configPending:
      request && reconfigureSlotBusy(request)
        ? {
            operation: request.operation,
            requestedAt: request.requestedAt,
            /** Ключи запроса `config-apply`; у запроса операции изменения контракта — нет. */
            keys: configApplyKeys(request.operation),
            ...(request.appliedAt ? { appliedAt: request.appliedAt } : {}),
            ...(request.error ? { error: short(request.error, SHORT) } : {}),
          }
        : null,
    configDrift: configDrift(h, root),
  };
}

/**
 * config.json разошёлся с конфигурацией процесса: файл правлен и не применён
 * (или применение отклонено, а файл остался с отклонённым значением). Байты
 * сверяются с загрузкой дёшево; digest считается только при изменённых
 * байтах — переформатирование без смысловой правки расхождением не считается.
 */
export function configDrift(h: DevContour, root: string) {
  const changed = h.configProvenance();
  if (!changed) return null;
  try {
    const fileDigest = loadedDigest(loadConfig(join(root, 'config.json')));
    return fileDigest === h.configDigest ? null : { fileDigest, reason: short(changed, SHORT)! };
  } catch (error) {
    return {
      fileDigest: null,
      reason: short(
        `config.json не принят: ${error instanceof Error ? error.message : String(error)}`,
        SHORT,
      )!,
    };
  }
}

const summaryQuery = z.object({
  board: z.string().max(200).optional(),
  boardRevision: z.coerce.number().int().min(1).optional(),
  revision: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/)
    .optional(),
  task: z.string().max(200).optional(),
  view: z.enum(['workspace']).optional(),
  accepted: z.enum(['1']).optional(),
});

/**
 * Отпечаток состояния процесса в номере сводки: расхождение config.json
 * (`configDrift`) и сбой проекции журнала. Пустая строка, когда их нет;
 * иначе число не меньше 2 — его не спутать с меткой lease `.1`.
 */
function processToken(h: DevContour, root: string) {
  const drift = configDrift(h, root);
  const error = h.store.projectionError;
  if (!drift && !error) return '';
  return String(
    parseInt(
      createHash('sha256')
        .update(JSON.stringify([drift, error ?? null]))
        .digest('hex')
        .slice(0, 12),
      16,
    ) + 2,
  );
}

function leaseOperations(state: DevContourState) {
  return state.changeSets.flatMap((c) => [
    ...c.verifications.filter((v) => v.status === 'active'),
    ...(c.deliveries ?? []).filter((d) => d.status === 'active'),
  ]);
}

/**
 * Из сроков владения панели важен только lease операции workspace: пока он
 * не истёк, задачи недоступны. Кэш со старыми сроками годится, пока ни один
 * показанный по нему срок не истёк после чтения кэша: продление срока
 * (heartbeat) ничего не меняет на экране, а heartbeat лидера и попыток
 * панели не касается вовсе. Истёкший срок, уже прочитанный истёкшим, не
 * продлевается (heartbeat операции отклоняется) — перечитывать незачем.
 */
function leaseStale(state: Readonly<DevContourState>, readAt: number) {
  const now = Date.now();
  return leaseOperations(state).some((o) => o.leaseUntil <= now && o.leaseUntil > readAt);
}

/** Сколько слитых и отображённых ссылкой ID попытки показывает сводка. */
const MAPPING = 20;

/**
 * Кэш сводки сервера (F60): ответ одной версии данных, запроса и
 * конфигурации считается один раз для всех опросов и вкладок. Действует до
 * ближайшего lease операции (`expiresAt`) и не дольше `maxAgeMs`: время
 * без движения попыток и проверок в ответе пересчитывается не реже этого.
 */
export const summaryCache = () =>
  new ProjectionCache<PanelSummary>({ maxAgeMs: SUMMARY_MAX_AGE_MS });
const SUMMARY_MAX_AGE_MS = 30_000;

/**
 * Периодическая сводка. `revision` — номер данных, которые клиент уже
 * показывает для той же области (доска, задача, вид): если данные не
 * менялись, возвращается только номер. Продление lease номер не меняет:
 * сводка сообщает `expiresAt` — срок ближайшего lease операции workspace, —
 * и после него клиент запрашивает сводку целиком, получая новый срок или
 * снятую блокировку. Всё в ответе — из одного снимка БД.
 */
export function panelSummary(
  h: DevContour,
  root: string,
  query: Record<string, string | undefined>,
  cache?: ProjectionCache<PanelSummary>,
) {
  const q = summaryQuery.parse(query);
  // Если lease операции истёк, пока читался снимок, другой процесс мог успеть
  // его продлить, а снимок этого не видит. Такой ответ не отдаётся: чтение
  // повторяется один раз в новом снимке. Продление после истечения
  // отклоняется, поэтому второй снимок уже точен.
  for (let attempt = 0; ; attempt++) {
    const result = summaryOnce(h, root, q, attempt === 0, cache);
    if (result) return result;
  }
}

function summaryOnce(
  h: DevContour,
  root: string,
  q: z.infer<typeof summaryQuery>,
  retryUncertain: boolean,
  cache?: ProjectionCache<PanelSummary>,
) {
  return h.store.snapshot(() => {
    const shared = h.store.readShared(leaseStale);
    const state = shared.state as DevContourState;
    // Один момент на весь ответ: номер, `expiresAt` и блокировка задач
    // считаются по нему и не расходятся, если lease истекает во время сборки.
    const now = Date.now();
    if (
      retryUncertain &&
      leaseOperations(state).some((o) => o.leaseUntil <= now && o.leaseUntil > shared.snapshotAt)
    )
      return undefined;
    const leases = leaseOperations(state)
      .map((o) => o.leaseUntil)
      .filter((at) => at > now);
    // Номер — данные и то, действует ли сейчас блокировка операции. Продление
    // lease его не меняет, а смена блокировки меняет: так ответ, собранный из
    // снимка, который ещё не видел продления, не закрепится у клиента
    // ответами «без изменений».
    //
    // Расхождение config.json с конфигурацией процесса и сбой проекции
    // журнала — состояние процесса, а не базы: их смена ревизию данных не
    // меняет. Они входят в номер второй частью (отпечаток), иначе «без
    // изменений» скрывало бы их до следующей записи (F60).
    const local = processToken(h, root);
    // Номер: ревизия данных, отпечаток процесса (если есть) и `.1`, пока
    // действует lease операции.
    const revision =
      // Тот же снимок, что у `shared`: ревизия совпадает с `shared.revision`.
      String(h.store.visibleRevision()) + (local ? `.${local}` : '') + (leases.length ? '.1' : '');
    if (q.revision === revision) return { revision, unchanged: true as const };
    if (!cache) return buildSummary(h, root, q, state, revision, leases, now);
    // Область — запрос без номера клиента: он решает только «без изменений».
    // Конфигурация — текстом: её замена и правка на месте не пишут в базу.
    const { revision: _known, ...scope } = q;
    void _known;
    return cache.get(JSON.stringify(scope), revision, [h, JSON.stringify(h.config)], () => {
      const value = buildSummary(h, root, q, state, revision, leases, now);
      return { value, until: value.expiresAt };
    });
  });
}

function buildSummary(
  h: DevContour,
  root: string,
  q: z.infer<typeof summaryQuery>,
  state: DevContourState,
  revision: string,
  leases: number[],
  now: number,
) {
  const running = new Set(state.runs.filter((r) => r.status === 'active').map((r) => r.taskId));
  const boards = state.boards.map((b) => boardLine(state, b, running));
  const ranked = boards
    .map((b, i) => ({
      b,
      i,
      rank: b.running ? 0 : b.revisions.at(-1)?.status === 'active' ? 1 : 2,
    }))
    .filter((x) => x.b.live)
    .sort((x, y) => x.rank - y.rank || x.i - y.i);
  const boardId =
    (q.board && state.boards.some((b) => b.id === q.board) ? q.board : undefined) ??
    ranked[0]?.b.id ??
    state.boards[0]?.id;
  const board = state.boards.find((b) => b.id === boardId);
  const boardOf = new Map<string, string>();
  for (const b of state.boards) for (const id of boardTasks(b)) boardOf.set(id, b.id);
  const inputs = inputHolds(h);
  const ready = readyTasks(state, inputs).map((t) => t.id);
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  // Задачи сводки: выбранная доска, их зависимости, выбранная задача, занятые,
  // готовые и ждущие решения. Остальные доски — компактными строками.
  // Выбранная доска — задачи текущей ревизии и ревизии, которую смотрят
  // (`boardRevision`); задачи прежних планов — только по такому запросу.
  const shownRevision = board?.revisions.find((r) => r.number === q.boardRevision);
  const include = new Set<string>([
    ...(board?.revisions.at(-1)?.taskIds ?? []),
    ...(shownRevision?.taskIds ?? []),
  ]);
  const withDependencies = (id: string) => {
    include.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) include.add(dep);
  };
  for (const id of [...include]) withDependencies(id);
  if (q.task) withDependencies(q.task);
  for (const id of running) withDependencies(id);
  for (const id of ready) withDependencies(id);
  // Текущая работа: готовые (в том числе ждущие зависимостей), упавшие,
  // занятые и ждущие решения — со своими зависимостями. Это ограничено
  // объёмом действующих планов, а не историей. Полная очередь с черновиками
  // всех досок — страницами (`/api/queue`).
  for (const t of state.tasks)
    if (
      !['done', 'cancelled', 'draft'].includes(t.status) ||
      (t.recovery && t.recovery.status !== 'retry')
    )
      withDependencies(t.id);
  // Общий граф: текущие ревизии незакрытых досок и задачи, от которых они
  // зависят, даже на принятых досках; принятые доски целиком — по запросу.
  let workspaceTaskIds: string[] | undefined;
  if (q.view === 'workspace') {
    const shown = state.boards.filter(
      (b) => q.accepted === '1' || b.revisions.at(-1)?.status === 'active',
    );
    const ids = new Set(shown.flatMap((b) => b.revisions.at(-1)!.taskIds));
    for (const id of [...ids]) for (const dep of byId.get(id)?.dependsOn ?? []) ids.add(dep);
    workspaceTaskIds = [...ids];
    for (const id of ids) include.add(id);
  }
  const held = heldInputs(h, inputs);
  const tasks = state.tasks
    .filter((t) => include.has(t.id))
    .map((t) => ({ ...uiTask(h, state, t, now, inputs, held), boardId: boardOf.get(t.id) }));
  const lastRun = new Map<string, Run>();
  for (const r of state.runs) if (include.has(r.taskId)) lastRun.set(r.taskId, r);
  const runs = [
    ...new Map(
      [...state.runs.filter((r) => r.status === 'active'), ...lastRun.values()].map((r) => [
        r.id,
        r,
      ]),
    ).values(),
  ].map((r) => runLine(r, boardOf.get(r.taskId), now));
  const recent = h.store.events();
  const attempts = state.contractAttempts ?? [];
  return {
    revision,
    /**
     * Когда истечёт ближайший lease операции workspace: после этого момента
     * доступность задач меняется без записи, и клиент запрашивает сводку
     * заново.
     */
    expiresAt: leases.length ? Math.min(...leases) : undefined,
    boardId,
    board: board && {
      ...board,
      // Последние ревизии и та, которую смотрят; ранние — страницами
      // (`/api/boards/:id/revisions`).
      revisions: board.revisions
        .filter((r, i) => i >= board.revisions.length - RECENT_REVISIONS || r === shownRevision)
        .map((r) => compactRevision(r)),
      revisionCount: board.revisions.length,
      phase: boardPhase(board, state.tasks),
    },
    boards,
    tasks,
    workspaceTaskIds,
    acceptedBoards: boards.filter((b) => b.revisions.at(-1)?.status === 'accepted').length,
    runs,
    /** Проверки вне попыток без движения (совместная, базы, доски). */
    operations: quietOperations(h, state, now, 'panel'),
    changeSets: state.changeSets.map(changeSetLine),
    // Контракт — строкой: текст, артефакты и обязательства проверки — в деталях.
    contracts: state.contracts.map((c) => ({
      id: c.id,
      title: c.title,
      repositoryId: c.repositoryId,
      digest: c.digest,
      approvedAt: c.approvedAt,
      contentBytes: c.content.length,
      artifactCount: c.artifacts?.length ?? 0,
      obligationCount: c.checks?.obligations.length ?? 0,
    })),
    // Последние попытки ревью без находок; все — страницами с находками.
    contractAttempts: attempts.slice(-20).map(({ findings, gaps, merged, demoted, ...a }) => ({
      ...clip(a),
      findingsCount: findings.length,
      ...(gaps ? { gapCount: gaps.length } : {}),
      // Слияния и ссылки сверки отображения — первые MAPPING и общее число.
      ...(merged?.length ? { merged: merged.slice(0, MAPPING), mergedCount: merged.length } : {}),
      ...(demoted?.length
        ? { demoted: demoted.slice(0, MAPPING), demotedCount: demoted.length }
        : {}),
    })),
    contractAttemptCount: attempts.length,
    paused: state.paused,
    pauseReason: state.pauseReason,
    waits: clip(state.waits),
    team: state.team,
    // Журнал в сводке — только строки; данные событий — в деталях журнала.
    events: recent.slice(0, 40).map((e) => ({ id: e.id, at: e.at, type: e.type })),
    // Остановка очереди тем же видом, что в `/api/state`, `/api/preparation`
    // и CLI: причина, подсказка и время. Баннер панели читает её.
    queue: queueStopOf(h, state, recent),
    journalError: short(h.store.projectionError, DIAGNOSTIC),
    workflows: new LeadWorkflow(h)
      .view(state)
      .map((w) => clip({ ...w, history: (w.history ?? []).slice(-5) })),
    dataRoot: resolve(root),
    ready,
    progress: progressOf(state, inputs),
    counts: {
      boards: state.boards.length,
      tasks: state.tasks.length,
      runs: state.runs.length,
      changeSets: state.changeSets.length,
    },
    config: {
      name: h.config.name,
      workspaceRoot: h.config.workspaceRoot,
      workspaceMode: h.config.workspaceMode,
      repositories: repositories(h.config),
      workspaceGates: h.config.workspaceGates,
      mode: h.config.mode,
      // Метка «без вызовов моделей» — только если их правда нет.
      modelRuntimes: modelRuntimes(h.config),
      approvalMode: h.config.approvalMode,
      // Порог вопросов исполнителя: элемент панели меняет его с ожидаемым
      // digest конфигурации или показывает объявление реестра.
      ...inputPolicyView(h, state, root),
      completionMode: h.config.completionMode,
      storage: h.config.storage,
      concurrency: h.config.concurrency,
      maxAttempts: h.config.maxAttempts,
      roles: h.config.roles,
      reviewer: h.config.reviewer,
      gates: h.config.gates,
      targetBranch: h.config.targetBranch,
      packs: h.config.packs,
    },
  };
}
export type PanelSummary = ReturnType<typeof buildSummary>;

/**
 * Агрегаты прогресса по всей истории: готовность по компонентам, проверки и
 * задачи без тестового evidence. Считаются на сервере — клиенту не нужны все
 * попытки.
 */
function progressOf(state: DevContourState, inputs: ReadonlyMap<string, string>) {
  const tasks = state.tasks.filter((t) => t.status !== 'cancelled');
  // Остановка вопросом записана отказом, но это ожидание ответа: повтор
  // запрещён, пока вопрос открыт. Сводка «Задач со сбоем» её не считает.
  const waitingInput = tasks.filter((t) => t.status === 'failed' && inputs.has(t.id)).length;
  const repos = [...new Set(tasks.map((t) => t.repositoryId))].sort();
  const gates = new Map<
    string,
    {
      gate: string;
      passed: number;
      failed: number;
      notApplicable: number;
      /** Записи интеграции, взятые из кандидата: PASS без исполнения, не запуск. */
      reused: number;
      tasks: Set<string>;
      phases: Set<string>;
    }
  >();
  const covered = new Set<string>();
  const rowOf = (gate: string) =>
    gates.get(gate) ?? {
      gate,
      passed: 0,
      failed: 0,
      notApplicable: 0,
      reused: 0,
      tasks: new Set<string>(),
      phases: new Set<string>(),
    };
  for (const run of state.runs)
    for (const e of run.evidence) {
      // Неисполненный условный gate — отдельный счёт: не PASS, не провал и
      // не покрытие задачи.
      if (e.kind === 'not-applicable') {
        const row = rowOf(e.gate);
        row.notApplicable += 1;
        gates.set(e.gate, row);
        continue;
      }
      if (e.kind !== 'test') continue;
      covered.add(run.taskId);
      const row = rowOf(e.gate);
      // Взятая из кандидата запись покрывает задачу, но запуском не считается.
      if (e.reusedEvidence) row.reused += 1;
      else row[e.passed ? 'passed' : 'failed'] += 1;
      row.tasks.add(run.taskId);
      row.phases.add(e.phase);
      gates.set(e.gate, row);
    }
  const uncovered = tasks.filter((t) => t.status === 'done' && !covered.has(t.id));
  return {
    total: tasks.length,
    done: tasks.filter((t) => t.status === 'done').length,
    drafts: tasks.filter((t) => t.status === 'draft').length,
    /** Упавшие задачи без открытого вопроса: их разбирают и повторяют. */
    failed: tasks.filter((t) => t.status === 'failed').length - waitingInput,
    /** Задачи, остановленные вопросом исполнителя и ждущие ответа. */
    waitingInput,
    statuses: Object.fromEntries(
      [...new Set(tasks.map((t) => t.status))].map((s) => [
        s,
        tasks.filter((t) => t.status === s).length,
      ]),
    ),
    blocks: repos.map((id) => {
      const own = tasks.filter((t) => t.repositoryId === id);
      return { id, done: own.filter((t) => t.status === 'done').length, total: own.length };
    }),
    gates: [...gates.values()]
      .sort((a, b) => a.gate.localeCompare(b.gate))
      .map((g) => ({
        gate: g.gate,
        passed: g.passed,
        failed: g.failed,
        ...(g.notApplicable ? { notApplicable: g.notApplicable } : {}),
        ...(g.reused ? { reused: g.reused } : {}),
        tasks: g.tasks.size,
        phases: [...g.phases],
      })),
    uncovered: uncovered.slice(0, 50).map((t) => ({ id: t.id, title: t.title })),
    uncoveredCount: uncovered.length,
  };
}

const page = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.number().int().min(0).default(0),
});
const paged = <T>(all: T[], query: Record<string, string | undefined>) => {
  const { limit, cursor } = page.parse(query);
  return {
    total: all.length,
    items: all.slice(cursor, cursor + limit),
    next: cursor + limit < all.length ? cursor + limit : null,
  };
};

/**
 * Страница дописываемой истории, новые сначала. `before` — номер записи от
 * начала истории (страница строго раньше неё): новые записи дописываются в
 * конец и такой курсор не сдвигают — в отличие от смещения от нового конца.
 */
function newestFirst<T>(all: T[], query: Record<string, string | undefined>) {
  const q = z
    .object({
      limit: z.coerce.number().int().min(1).max(50).default(20),
      before: z.coerce.number().int().min(0).optional(),
    })
    .parse(query);
  const end = Math.min(q.before ?? all.length, all.length);
  const start = Math.max(0, end - q.limit);
  return {
    total: all.length,
    items: all.slice(start, end).reverse(),
    nextBefore: start > 0 ? start : null,
  };
}

function sharedState(h: DevContour) {
  return h.store.readShared().state as DevContourState;
}

/** Задача целиком и первая страница попыток (новые сначала) из одного снимка. */
export function panelTask(h: DevContour, id: string, query: Record<string, string | undefined>) {
  return h.store.snapshot(() => {
    const shared = h.store.readShared();
    const state = shared.state as DevContourState;
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw new DomainError('Задача не найдена', 404);
    // Один момент на весь ответ: lease-причины считаются по нему.
    const now = Date.now();
    // Запись целиком; диагностика отказа и эпизоды восстановления — с
    // ограниченными строками, последние 20 эпизодов.
    const { failure, hold, recovery, recoveryHistory, ...rest } = task;
    return {
      revision: shared.revision,
      task: {
        ...withoutTokens(rest),
        // Квитанция завершения: проверки с первыми 200 testcases каждая.
        ...(rest.sharedCompletion
          ? {
              sharedCompletion: {
                ...rest.sharedCompletion,
                receipt: {
                  ...rest.sharedCompletion.receipt,
                  checks: rest.sharedCompletion.receipt.checks.slice(0, 50).map((c) => ({
                    ...c,
                    tests: c.tests && clip(c.tests.slice(0, 200), SHORT),
                    testsCount: c.tests?.length,
                  })),
                  checksCount: rest.sharedCompletion.receipt.checks.length,
                },
              },
            }
          : {}),
        ...(failure !== undefined ? { failure: short(failure, DIAGNOSTIC) } : {}),
        ...(hold ? { hold: clip(hold) } : {}),
        // Эпизоды восстановления: последние записи истории со счётчиком,
        // остальное — страницами (`/api/tasks/:id/recovery-history`).
        ...(recovery ? { recovery: recoveryLine(recovery, RECOVERY_HISTORY) } : {}),
        ...(recoveryHistory
          ? {
              recoveryHistory: recoveryHistory.slice(-20).map((r) => recoveryLine(r, 5)),
              recoveryHistoryCount: recoveryHistory.length,
            }
          : {}),
        specDigest: specDigest(task),
        blockers: blockers(task, state, inputHolds(h)),
        progress: taskProgress(h, state, task, now),
        checks: clip(checksSummary(task)),
      },
      dependencies: task.dependsOn.map((d) => {
        const t = state.tasks.find((x) => x.id === d);
        return { id: d, title: t?.title, status: t?.status };
      }),
      runs: runsPage(h, state, id, query),
    };
  });
}

function recoveryLine(r: PropertyRecovery, history: number) {
  return { ...clip(r), history: clip(r.history.slice(-history)), historyCount: r.history.length };
}

/** История текущего эпизода восстановления задачи страницами, новые сначала. */
export function panelRecoveryHistory(
  h: DevContour,
  id: string,
  query: Record<string, string | undefined>,
) {
  const task = sharedState(h).tasks.find((t) => t.id === id);
  if (!task) throw new DomainError('Задача не найдена', 404);
  if (!task.recovery) throw new DomainError('У задачи нет эпизода восстановления', 404);
  // Курсор относится к эпизоду: после смены эпизода прежний курсор не
  // продолжает историю нового, а отклоняется.
  if (query.episode && query.episode !== task.recovery.id)
    throw new DomainError('Эпизод восстановления сменился: загрузите историю заново', 409);
  const result = newestFirst(task.recovery.history, query);
  return { episode: task.recovery.id, ...result, items: clip(result.items) };
}

/**
 * Страница попыток задачи, новые сначала. `before` — id попытки: страница
 * строго старше неё. Такой курсор не сдвигается, когда появляются новые
 * попытки (в отличие от смещения).
 */
function runsPage(
  h: DevContour,
  state: DevContourState,
  taskId: string,
  query: Record<string, string | undefined>,
) {
  const own = state.runs.filter((r) => r.taskId === taskId);
  // Остановка вопросом сверх предела вопросов засчитана в попытки: «Ход
  // попыток» называет это, а не показывает её как бесплатную. Вердикт —
  // движка в момент остановки (журнал), а не по текущему `maxAttempts`.
  const { counted } = questionStops(own, h.config.maxAttempts, questionVerdicts(h));
  const questions = stopQuestions(h, taskId);
  const all = [...own].reverse();
  const before = query.before;
  const from = before ? all.findIndex((r) => r.id === before) + 1 : 0;
  if (before && from === 0) throw new DomainError('Попытка курсора не найдена', 404);
  const { limit, cursor } = page.parse(before ? { ...query, cursor: '0' } : query);
  const start = before ? from : cursor;
  const items = all.slice(start, start + limit);
  return {
    total: all.length,
    items: items.map((run) => ({
      ...runDetail(run, questions.get(run.id)),
      ...(counted.has(run.id) ? { counted: true } : {}),
    })),
    next: start + limit < all.length ? start + limit : null,
    nextBefore: start + limit < all.length ? items.at(-1)!.id : null,
  };
}
export function panelRuns(
  h: DevContour,
  taskId: string,
  query: Record<string, string | undefined>,
) {
  return runsPage(h, sharedState(h), taskId, query);
}

/**
 * Попытка для деталей: строки диагностики ограничены, лог — хвостом, тесты и
 * находки — первыми записями; patch черновика — только по своей команде.
 */
function runDetail(run: Run, asked?: InputQuestion) {
  const { partial, evidence, assumptions, ...rest } = run;
  const decisions = assumptionLines(
    { assumptions, inputPolicy: run.inputPolicy, failureKind: run.failureKind },
    asked,
  );
  return {
    ...clip(rest),
    // Токен владения попыткой — не для панели.
    token: '',
    // Решения исполнителя ниже порога — рядом с результатом попытки.
    ...(decisions.length ? { assumptions: decisions } : {}),
    ...(partial ? { partial: clip({ ...partial, patch: undefined }) } : {}),
    evidence: evidence.slice(0, 100).map(({ log, tests, findings, ...e }) => ({
      ...clip(e),
      log: tail(log),
      tests: tests && clip(tests.slice(0, 200), SHORT),
      testsCount: tests?.length,
      findings: findings && clip(findings.slice(0, 50), SHORT),
      findingsCount: findings?.length,
    })),
  };
}

export function panelRun(h: DevContour, id: string) {
  const run = sharedState(h).runs.find((r) => r.id === id);
  if (!run) throw new DomainError('Попытка не найдена', 404);
  return runDetail(run, stopQuestions(h, run.taskId).get(run.id));
}

/**
 * ChangeSet: прежние проверки страницами (без снимков и токенов), поставки —
 * последними 20, снимок задач любой проверки — отдельной страницей по
 * `verification`.
 */
export function panelChangeSet(
  h: DevContour,
  id: string,
  query: Record<string, string | undefined>,
) {
  const c = sharedState(h).changeSets.find((x) => x.id === id);
  if (!c) throw new DomainError('ChangeSet не найден', 404);
  const history = newestFirst(c.verifications, query);
  const chosen = query.verification
    ? c.verifications.find((v) => v.id === query.verification)
    : undefined;
  if (query.verification && !chosen) throw new DomainError('Проверка не найдена', 404);
  const deliveries = [...(c.deliveries ?? [])].reverse();
  return {
    ...changeSetLine(c),
    description: c.description,
    deliveries: deliveries.slice(0, 20).map(deliveryLine),
    deliveryCount: deliveries.length,
    history: { ...history, items: history.items.map((v) => verificationLine(v, 'tail')) },
    snapshot: chosen && {
      verificationId: chosen.id,
      ...(() => {
        const tasks = paged(chosen.tasks, {
          limit: query.taskLimit,
          cursor: query.taskCursor,
        });
        return {
          ...tasks,
          items: tasks.items.map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            repositoryId: t.repositoryId,
            resultSha: t.resultSha,
            dependsOn: t.dependsOn,
          })),
        };
      })(),
    },
  };
}

/** Ревизии доски страницами, новые сначала: причины сокращены, без задач снимка. */
export function panelRevisions(
  h: DevContour,
  boardId: string,
  query: Record<string, string | undefined>,
) {
  const board = sharedState(h).boards.find((b) => b.id === boardId);
  if (!board) throw new DomainError('Доска не найдена', 404);
  const result = newestFirst(board.revisions, query);
  return { ...result, items: result.items.map((r) => compactRevision(r)) };
}

/** Ревизия доски целиком (причина без сокращения), без копий задач снимка. */
export function panelRevision(h: DevContour, boardId: string, number: number) {
  const board = sharedState(h).boards.find((b) => b.id === boardId);
  if (!board) throw new DomainError('Доска не найдена', 404);
  const revision = board.revisions.find((r) => r.number === number);
  if (!revision) throw new DomainError('Ревизия не найдена', 404);
  return { ...revision, snapshot: revision.snapshot && { ...revision.snapshot, tasks: [] } };
}

export function panelContract(h: DevContour, id: string) {
  const c = sharedState(h).contracts.find((x) => x.id === id);
  if (!c) throw new DomainError('Контракт не найден', 404);
  return c;
}

/** Журнал событий страницами по ≤ 50: новые сначала, `before` — id события. */
export function panelEvents(h: DevContour, query: Record<string, string | undefined>) {
  const q = z
    .object({
      before: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(50).default(40),
    })
    .parse(query);
  const items = h.store
    .eventsPage(q.before, q.limit)
    .map((e) => ({ id: e.id, at: e.at, type: e.type, data: eventData(e.data) }));
  return { items, next: items.length === q.limit ? items.at(-1)!.id : null };
}

/**
 * Поиск задач по всем доскам для выбора зависимостей: компактные строки
 * страницами; `superseded` — у задачи есть замена (считается по всем задачам).
 */
export function panelTaskSearch(h: DevContour, query: Record<string, string | undefined>) {
  const state = sharedState(h);
  const text = (query.q ?? '').toLowerCase();
  const replaced = new Set(state.tasks.flatMap((t) => (t.supersedes ? [t.supersedes] : [])));
  const boardOf = new Map<string, string>();
  for (const b of state.boards) for (const id of boardTasks(b)) boardOf.set(id, b.id);
  const all = state.tasks.filter(
    (t) => !text || t.title.toLowerCase().includes(text) || t.id.toLowerCase().includes(text),
  );
  const result = paged(all, query);
  return {
    ...result,
    items: result.items.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      supersedes: t.supersedes,
      superseded: replaced.has(t.id),
      repositoryId: t.repositoryId,
      boardId: boardOf.get(t.id),
    })),
  };
}

/** Сводки держащих вопросов: один просмотр запросов на ответ панели, а не на задачу. */
type HeldInputs = ReadonlyMap<string, { state: string; resume?: ResumeView }>;
function heldInputs(h: DevContour, inputs: ReadonlyMap<string, string>): HeldInputs {
  if (!inputs.size) return new Map();
  const held = new Set(inputs.values());
  return new Map(
    new InputService(h)
      .list()
      .requests.filter((r) => held.has(r.requestId))
      .map((r) => [r.requestId, { state: r.state, ...(r.resume ? { resume: r.resume } : {}) }]),
  );
}

/**
 * Вопрос, который держит задачу, на доске: фаза прохода сервера после ответа
 * оператора (`inputResume`) или ответ, который доводит ведущий
 * (`inputAnswered`) — вместо «Ждёт ответа», когда ответ уже есть.
 */
function inputResumeOf(requestId: string | undefined, held: HeldInputs | undefined) {
  const summary = requestId ? held?.get(requestId) : undefined;
  if (!summary) return {};
  if (summary.resume) return { inputResume: summary.resume };
  return summary.state === 'awaiting-answer' ? {} : { inputAnswered: true as const };
}

/** Очередь всех досок: незавершённые и неотменённые задачи страницами. */
export function panelQueue(h: DevContour, query: Record<string, string | undefined>) {
  const state = sharedState(h);
  const active = ['running', 'verifying', 'reviewing', 'integrating'];
  // Те же незакрытые зависимости, что `blockers()`, но одним проходом по
  // задачам для всей страницы.
  const done = new Set(state.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const result = paged(
    state.tasks.filter((t) => !['done', 'cancelled', ...active].includes(t.status)),
    query,
  );
  // Вопрос исполнителя держит задачу: движок записал остановку отказом, но
  // очередь называет ожидание ответа и следующий шаг, а не сбой.
  const holds = inputHolds(h);
  const inputOf = (taskId: string, requestId: string) => {
    const r = new InputService(h).list({ taskId }).requests.find((x) => x.requestId === requestId);
    return r
      ? {
          requestId,
          state: r.state,
          actor: r.actor,
          kind: r.kind,
          operatorMode: h.config.approvalMode === 'operator',
          ...(r.resume ? { resume: r.resume } : {}),
        }
      : { requestId };
  };
  return {
    ...result,
    items: result.items.map((t) => {
      const held = holds.get(t.id);
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        role: t.role,
        repositoryId: t.repositoryId,
        // Готовая задача с незакрытыми зависимостями ждёт, а не готова к
        // выдаче: панель называет её тем же словом, что граф и список.
        blockers: [
          ...t.dependsOn.filter((id) => !done.has(id)),
          ...(held ? ['input:' + held] : []),
        ],
        ...(held ? { input: inputOf(t.id, held) } : {}),
      };
    }),
  };
}

/** Попытки ревью контрактов и планов страницами, новые сначала, с находками. */
export function panelContractAttempts(h: DevContour, query: Record<string, string | undefined>) {
  const result = paged([...(sharedState(h).contractAttempts ?? [])].reverse(), query);
  return {
    ...result,
    items: result.items.map(({ findings, ...a }) => ({
      ...clip(a),
      findings: clip(findings.slice(0, FINDINGS)),
      findingsCount: findings.length,
    })),
  };
}

/** Находки одной попытки ревью страницами — продолжение первых `FINDINGS`. */
export function panelContractAttemptFindings(
  h: DevContour,
  id: string,
  query: Record<string, string | undefined>,
) {
  const attempt = (sharedState(h).contractAttempts ?? []).find((a) => a.id === id);
  if (!attempt) throw new DomainError('Попытка ревью не найдена', 404);
  const result = paged(attempt.findings, query);
  return { ...result, items: clip(result.items) };
}
