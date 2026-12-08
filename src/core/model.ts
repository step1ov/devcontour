import {
  preparationBinding,
  preparationRequest,
  featureId,
  type PreparationState,
} from './preparation-model.ts';
import type { FailureKind } from './failure.ts';
import { priceSchema } from './usage.ts';
import type { ReviewInspection } from './review.ts';
import { z } from 'zod';
import type { AttemptState, JointBudgetCheckpoint } from 'devcontour-harness/contracts';
import {
  GATE_SCOPE_LIMIT,
  dependencyStoreSchema,
  generatorSchema,
  MAX_GENERATORS,
  DEFAULT_STALL_SWEEP,
  gateScopeTooBig,
  gateWhenSchema,
  type GateApplicability,
} from 'devcontour-harness/contracts';
import type { CompletionReceipt } from './sync-model.ts';
import {
  environmentSchema,
  lifecycleSchema,
  stepSchema,
  toolProfileSchema,
  forgeSchema,
  forgeConnectionSchema,
  previewSchema,
  type DependencySnapshot,
  type Delivery,
} from './integrations.ts';
// Встроенные роли — умолчание для нового контура, а не полный список. Продукт
// с мобильным приложением, админкой и бэкендом не укладывается в четыре: у
// мобильной разработки своя область записи и свой инструментарий, а тестировщик
// веба и тестировщик приложения гоняют разные прогоны. Роли объявляет workspace,
// инструмент лишь требует, чтобы у объявленной роли были runtime и ревьюер.
export const roles = ['architect', 'backend', 'frontend', 'qa'] as const;
export const roleId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,30}$/, 'Идентификатор роли: строчные латинские буквы, цифры и дефис');
export const taskStatuses = [
  'draft',
  'ready',
  'running',
  'verifying',
  'reviewing',
  'integrating',
  'done',
  'failed',
  'cancelled',
] as const;
export type Role = string;
export type TaskStatus = (typeof taskStatuses)[number];
export type RuntimeName = 'codex' | 'claude' | 'demo';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
/** Ссылка на gate или на именованную группу gates компонента (`@имя`). */
const gateRef = z.string().regex(/^@?[A-Za-z0-9_-]{1,80}$/);
/**
 * Именованные группы gates компонента: набор объявляется один раз и
 * подключается к задаче по имени. Члены — gates профиля или другие группы
 * (`@имя`), без циклов. Ничего не подключается неявно.
 */
/** Группы gates компонента: не больше 100 групп по 100 ссылок. */
const gateGroups = z
  .record(id, z.array(gateRef).min(1).max(100))
  .refine((g) => Object.keys(g).length <= 100, 'Не больше 100 групп gates');
export const relativePath = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes(':') &&
      !/[*?\[\]]/.test(p) &&
      !p.split('/').some((part) => part === '..' || part === '.') &&
      !p.includes('\0'),
    'Ожидается относительный путь без glob, . или ..',
  );
export const discoveryInput = z.object({
  kind: z.enum(['bug', 'debt']),
  title: z.string().min(3).max(180),
  path: relativePath,
  line: z.number().int().positive(),
  observation: z.string().min(10).max(3000),
  consequence: z.string().min(3).max(1500),
  reproduction: z.string().min(3).max(3000),
});
export type Discovery = z.infer<typeof discoveryInput>;
export const contextPackSchema = z.object({
  id,
  version: z.string().min(1),
  repositoryId: id.default('main'),
  roles: z.array(roleId).default([]),
  files: z.array(relativePath).min(1).max(30),
  /**
   * Второй уровень пакета: файлы, которые исполнителю **названы**, но не
   * вложены в промпт. Правила, нужные в большинстве обращений, живут в `files`;
   * длинные примеры, таблицы и краевые случаи — здесь. Библиотека стандартов
   * на сотни килобайт иначе не помещается: вложить её целиком нельзя, а
   * выбросить — значит потерять именно те детали, ради которых её писали.
   *
   * Содержимое участвует в digest наравне с `files`: изменилась справка —
   * закрепление недействительно, как и для правил.
   */
  references: z.array(relativePath).max(60).default([]),
  revision: z
    .string()
    .regex(/^[a-f0-9]{40,64}$/)
    .optional(),
  digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type ContextPack = z.infer<typeof contextPackSchema>;
export const resourceSchema = z.object({
  id,
  kind: z.enum(['device', 'port', 'account', 'service']),
  value: z.string().trim().min(1).max(300),
});
export type Resource = z.infer<typeof resourceSchema>;

/** Стабильный id свойства: testcase в JUnit, testId в отчёте свойств. */
export const propertyIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,200}$/, 'property ID без пробелов');
export const requirementLink = z.strictObject({
  id: z.string().regex(/^REQ-[A-Za-z0-9_-]{1,64}$/),
  source: relativePath,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().min(3).max(12000),
  gate: id,
  scenario: z.string().min(3).max(1500),
  /**
   * Идентификатор testcase, который проверяет этот сценарий, — как его
   * называет отчёт проверки (`classname.name` в JUnit).
   *
   * Без него подтверждение означает лишь «на этом SHA у этого гейта есть
   * зелёное evidence»: зелёным гейт бывает и когда заявленное поведение не
   * проверяет никто. Поле необязательное намеренно — прежние задачи его не
   * содержат и читаются с прежним, более слабым уровнем доказательства,
   * названным прямо, а не переписываются задним числом.
   */
  testId: z.string().min(1).max(300).optional(),
});
export type RequirementLink = z.infer<typeof requirementLink>;
/**
 * Предел ссылок на gates в одной области задачи (собственная область и
 * область потребителя) берётся из harness (`GATE_SCOPE_LIMIT`): поручение
 * исполнения проверяет тот же предел, и задача, принятая здесь, не падает при
 * проекции в движок. Он равен пределу gates профиля стека: задача может
 * назвать весь профиль, и «включите gate в область задачи» выполнимо одной
 * задачей. Превышение — понятный отказ с величиной и исправлением.
 */
export { GATE_SCOPE_LIMIT };
const gateScope = z.array(gateRef).max(GATE_SCOPE_LIMIT, { error: gateScopeTooBig });
/** Пределы постановки: общие для задачи и задачи плана, чей draft задаёт harness. */
export const TASK_LIMITS = {
  relatedRepositories: 100,
  dependsOn: 100,
  acceptance: 30,
  contracts: 30,
} as const;
export const taskInput = z.object({
  preparation: preparationBinding.optional(),
  // Which approved product feature this task delivers, so the panel can show
  // feature readiness instead of a flat task count.
  featureId: featureId.optional(),
  requirements: z.array(requirementLink).max(30).optional(),
  assignee: z
    .string()
    .regex(/^[A-Za-z0-9_.@-]{1,80}$/)
    .optional(),
  repositoryId: id.default('main'),
  scope: z.enum(['component', 'workspace']).default('component'),
  relatedRepositories: z.array(id).optional(),
  title: z.string().trim().min(3).max(180),
  description: z.string().trim().min(10).max(12000),
  role: roleId,
  dependsOn: z.array(id).max(TASK_LIMITS.dependsOn).default([]),
  acceptance: z.array(z.string().trim().min(3).max(1500)).min(1).max(TASK_LIMITS.acceptance),
  contracts: z.array(id).max(TASK_LIMITS.contracts).default([]),
  contextPacks: z.array(id).max(30).optional(),
  writePaths: z.array(relativePath).min(1).max(100).optional(),
  // Область доказательства: подмножество проверок профиля, которым эта задача
  // доказывает себя. У задачи уже есть область записи; без области
  // доказательства параллельная декомпозиция упирается в общий набор, где
  // зелёный gate не различает, чьи ожидания закрыты. Полный набор остаётся
  // обязательным для приёмки доски и релиза.
  gates: gateScope.optional(),
  /**
   * Явная область проверок потребителей: компоненты, которые зависят от
   * компонента задачи, и их gates или группы. Они выполняются на integration
   * задачи против её интегрированного результата. Без объявления потребители
   * не проверяются — ничего не подключается неявно.
   */
  consumers: z
    .array(z.object({ repositoryId: id, gates: gateScope.min(1) }))
    .max(10)
    .optional(),
  /**
   * Область задачи в договоре проверки: свойства, которые эта задача обязана
   * подтвердить сейчас. Остальные свойства договора относятся к зависимостям
   * или следующим задачам. Нет поля — прежний договор: механизм для задачи
   * не включён, доказательство прежнего уровня.
   */
  properties: z.array(propertyIdSchema).max(30).optional(),
  resources: z.array(id).max(20).optional(),
  finding: discoveryInput
    .extend({
      fingerprint: z.string(),
      sourceTaskId: id,
      sourceRunId: z.string(),
      sourceSha: z.string(),
      verification: z.literal('proposed'),
    })
    .optional(),
});
export type TaskInput = z.infer<typeof taskInput>;
/** Шаблонная приёмка черновика находки агента до разбора ведущим. */
export const FINDING_ACCEPTANCE: readonly string[] = [
  'Воспроизвести находку и сохранить доказательство до изменения кода.',
  'После исправления выполнить регрессионный сценарий и обязательные проверки.',
];
/** Находка ещё не разобрана ведущим: ревью плана отвергло бы её как непроверенную. */
export const unverifiedFinding = (t: Pick<Task, 'finding' | 'triagedAt'>) =>
  !!t.finding && !t.triagedAt;
export const relatedRepositoriesTooMany = `Связанных компонентов не больше ${TASK_LIMITS.relatedRepositories}`;
/**
 * Новая постановка. `taskInput` читает и уже сохранённые задачи (Git sync,
 * digest workflow), поэтому предел живёт здесь: прежняя запись сверх него
 * продолжает загружаться.
 */
export const taskIngest = taskInput.extend({
  preparation: preparationRequest.optional(),
  relatedRepositories: z
    .array(id)
    .max(TASK_LIMITS.relatedRepositories, relatedRepositoriesTooMany)
    .optional(),
});
/**
 * Предел документа контракта в знаках (как `String.length`): тот же, что у
 * записи контракта в синхронизации команды. Предупреждение — от 90 %
 * предела: следующая правка такого документа его, скорее всего, превысит.
 */
export const CONTRACT_CONTENT_MAX = 60000;
export const CONTRACT_CONTENT_WARN = 54000;
/**
 * С 75 % предела документ пора консолидировать (F20): переписать накопленные
 * поправки в описание текущего поведения без изменения смысла.
 */
export const CONTRACT_CONTENT_CONSOLIDATE = 45000;
/**
 * Столько поправок документа (смысловых редакций после первой регистрации
 * или последней консолидации) — совет консолидировать, если документ не
 * меньше `CONTRACT_CONSOLIDATE_MIN`: короткий документ, поправки которого
 * переписаны на месте, консолидировать нечем.
 */
export const CONTRACT_CONSOLIDATE_AFTER = 6;
export const CONTRACT_CONSOLIDATE_MIN = 30000;
export interface Task extends TaskInput {
  sharedCompletion?: { receipt: CompletionReceipt; sourceCommit: string };
  /**
   * Когда ведущий разобрал находку агента правкой черновика (`editTask`).
   * Вне постановки и вне строгой схемы находки: прежняя версия, читая
   * задачу нестрогим `taskInput`, поле отбрасывает, а не отказывает.
   */
  triagedAt?: string;
  /**
   * Кто отменил задачу (актёр `work.cancelled`): `operator` — человек, `host`
   * — ведущий агент (`cancel --by host`). Локальная запись, в Git не
   * переносится; нет поля — отмена прежней версии или с клона, актёр неизвестен.
   */
  cancelledBy?: import('devcontour-harness').CancelActor;
  /**
   * Когда постановка черновика последний раз изменена правкой (`editTask`).
   * Вне постановки; локальная запись, в Git не переносится. По ней принятое
   * обращение обсуждения может ссылаться на исправленный черновик.
   */
  specEditedAt?: string;
  id: string;
  status: TaskStatus;
  /**
   * Задачу удерживает операция изменения контракта: выдача её пропускает,
   * пока задачи не перепривязаны к новой редакции и не утверждены заново.
   */
  hold?: { operation: string; reason: string };
  /** Выдача остановлена бюджетом: превышен или не определён. Снимается сама, когда бюджет позволяет. */
  budgetBlock?: { reason: string; at: string };
  supersedes?: string;
  /**
   * Привязки к историям INTENT, сделанные после приёмки (`task_story`).
   * Вне постановки: утверждённый digest и принятый результат не меняются.
   */
  storyBindings?: import('./intent.ts').StoryBinding[];
  createdAt: string;
  approvedAt?: string;
  approvedDigest?: string;
  /**
   * Утверждённая область проверок: gates и потребители. Отдельно от
   * `approvedDigest`, чтобы утверждения до её появления оставались
   * действительными; нет поля — утверждение прежнего формата.
   */
  approvedScope?: string;
  /**
   * Digest политики исполнения (`executionDigest`), при которой план задачи
   * утверждён. Граф доски проецируется с ним, и смена политики после
   * утверждения (команда gate, правило вендора ревью, область записи) не
   * выдаёт задачу до повторного утверждения. Локальная запись: в Git не
   * переносится (путь компонента входит в политику и у клонов разный). Нет
   * поля — утверждение прежней версии; первый такт controller закрепляет за
   * ним текущую политику.
   */
  approvedPolicy?: string;
  contractDigests: Record<string, string>;
  activeRunId?: string;
  attempt: number;
  /**
   * Сколько раз утверждение новой постановки начинало счёт попыток заново
   * (D47): автоматически — не больше одного раза за жизнь задачи. Локальная
   * запись: в Git не переносится.
   */
  attemptRestarts?: number;
  /**
   * Задачу вернули в черновик из отмены человеком (D46): счёт попыток новая
   * постановка автоматически не перезапускает. Локальная запись.
   */
  restartBlocked?: 'human-cancel';
  resultSha?: string;
  failure?: string;
  /**
   * Принятая задачей версия корпуса подтверждённых случаев. В постановку не
   * входит: утверждённый digest задачи не меняется, а действующая версия
   * проверок считается из постановки, контрактов, политики и этой версии.
   */
  checkVersion?: { suite: string; number: number; digest: string };
  /**
   * Эпизод повторяющихся отказов по свойству (правила — harness).
   * Локальная операция установки: в Git не переносится.
   */
  recovery?: import('devcontour-harness').PropertyRecovery;
  recoveryHistory?: import('devcontour-harness').PropertyRecovery[];
  /** Класс последнего отказа, поставленный в точке его обнаружения. */
  failureKind?: FailureKind;
  /** Отпечаток последнего отказа: по нему считаются одинаковые повторы. */
  failureFingerprint?: string;
  /** Незасчитанные отказы окружения после начала работы (счётчик движка). */
  neutralFailures?: number;
  /*
   * Поля исполнения движка harness 0.1.0-alpha.60–alpha.81 (`WorkState`):
   * хранятся как есть и в Git не переносятся (локальная операция установки).
   * Без них движок терял бы при каждой записи решения ревью кода, доработку
   * после приёмки, разборы ведущего, удержание gate и счёт недоступности
   * провайдера.
   */
  /** Отказы подряд «провайдер недоступен» (alpha.81): пауза перед повтором. */
  providerUnreachable?: number;
  /** Находки ревью кода, принятые ограничением (alpha.60, `review-accept`). */
  codeReviewDecisions?: import('devcontour-harness').WorkState['codeReviewDecisions'];
  /** Доработка принятой работы (alpha.65). */
  rework?: import('devcontour-harness').WorkState['rework'];
  /** Разборы и сбросы ведущего (alpha.66). */
  leadRecovery?: import('devcontour-harness').WorkState['leadRecovery'];
  /** Предложения исполнителя: follow-up и разделение (alpha.70). */
  proposals?: import('devcontour-harness').WorkState['proposals'];
  /** Исследование исполнителя (alpha.70). */
  research?: import('devcontour-harness').WorkState['research'];
  /** Удержание gate отказом окружения без повтора (alpha.66). */
  environmentHold?: import('devcontour-harness').WorkState['environmentHold'];
  approval?: Approval;
  /**
   * Снимок контекста с ответами на вопросы исполнителя, активированный
   * `applyInput`/`carryInput` (порт `InputHost`): claim закрепляет его, пока
   * утверждение задачи то же (`approvedDigest`). Локальная запись: в Git не
   * переносится. Нет поля — контекст задачи живой, из закреплённых пакетов.
   */
  inputContext?: TaskInputContext;
}
/** Активированный снимок контекста с ответами (`Task.inputContext`). */
export interface TaskInputContext {
  /** Digest снимка (`contextDigest`), закреплённого в `context-snapshots`. */
  digest: string;
  /** Утверждение задачи, к которому привязан снимок: другое — снимок не действует. */
  approvedDigest?: string;
  /**
   * Постановка черновика, в котором снимок активирован (нет `approvedDigest`):
   * утверждение именно этой постановки привязывает снимок к себе.
   */
  specDigest?: string;
  /** Запросы, ответы которых несёт снимок, по порядку активации. */
  requestIds: string[];
  /** Digest основания продолжения последней активации. */
  targetDigest: string;
  actor: 'agent' | 'operator';
  activatedAt: string;
}
export interface Approval {
  actor: 'operator' | 'agent';
  authorRuntime?: 'codex' | 'claude';
  reviewerRuntime?: 'codex' | 'claude';
  artifact?: string;
  digest?: string;
}
export interface Revision {
  number: number;
  status: 'active' | 'accepted';
  reason: string;
  taskIds: string[];
  createdAt: string;
  acceptedAt?: string;
  acceptance?: Approval;
  snapshot?: { tasks: Task[]; sha: string; digest: string; repositories?: Record<string, string> };
}
export interface Board {
  scope?: 'component' | 'workspace';
  repositoryId?: string;
  id: string;
  title: string;
  description: string;
  revisions: Revision[];
}
/**
 * Нормативный артефакт контракта: схема, файл приёмки, эталон. Закреплён
 * закоммиченной ревизией: изменение содержимого — другой контракт.
 */
export interface ContractArtifact {
  repositoryId: string;
  path: string;
  /** Зачем артефакт договору: «схема ответа», «приёмочные тесты». */
  purpose: string;
  revision: string;
  blob: string;
  digest: string;
}
export interface Contract {
  repositoryId?: string;
  id: string;
  title: string;
  content: string;
  digest: string;
  /**
   * Файл репозитория, из которого прочитан контракт. Пока предложение несло
   * копию текста, на ревью можно было отправить устаревший снимок, а принятый
   * digest не относился ни к чему в дереве. Путь возвращает связь: видно, где
   * живёт контракт и что именно закреплено.
   */
  source?: string;
  /**
   * Нормативные артефакты, закреплённые вместе с документом. Нет поля —
   * прежний договор: закреплён только текст контракта.
   */
  artifacts?: ContractArtifact[];
  /**
   * Формула закрепления. 2 — digest артефакта по точным байтам blob, blob
   * входит в digest контракта. Нет поля — первая формула: digest обрезанного
   * текста, blob в digest контракта не входит. Утверждённая история
   * проверяется по своей формуле и не переписывается.
   */
  pinVersion?: 2;
  /**
   * Договор проверки: обязательства, способ проверки, покрытие и политика
   * расширения корпуса (см. core/checks.ts). Входит в digest контракта. Нет
   * поля — прежний договор без структурированных обязательств.
   */
  checks?: import('./checks.ts').CheckDeclaration;
  /**
   * Реализация под тестом: пути, которые закреплённые артефакты импортируют
   * намеренно и которые пишет исполнитель. Входит в digest, если объявлена:
   * назвать helper приёмки реализацией — другой договор с новым ревью.
   */
  underTest?: string[];
  /**
   * Консолидация: редакция переписывает текст `from` — последней редакции
   * того же документа — без изменения смысла; артефакты, checks и underTest
   * те же. `review` — попытка ревью равносильности (id каталога решения).
   * Задачи, привязанные к `from`, сохраняют привязку и утверждение
   * (`supersededBy`). Нет поля — обычная редакция.
   */
  consolidates?: { from: string; review: string };
  /**
   * Предыдущая редакция того же документа на момент регистрации. Порядок
   * редакций — по этим ссылкам, а не по позиции в реестре: после Git sync
   * записи приходят в порядке ключей (UUID). Нет поля — запись прежней
   * версии: её место определяют время утверждения и порядок реестра.
   */
  previous?: string;
  approvedAt: string;
  approval?: Approval;
}
export interface Evidence {
  /** Проверка потребителя: компонент, в рабочем дереве которого она выполнена. */
  consumer?: string;
  inspection?: ReviewInspection;
  id: string;
  runId: string;
  /**
   * `not-applicable` — gate с `when.paths` не исполнялся: настоящий diff фазы
   * не задел ни одного его пути и неявного входа (`notApplicable`). Это не
   * PASS и не провал: запись `passed: false` без команды и лога, и ни одно
   * доказательство (сценарий, требование, testcase) её не читает.
   */
  kind: 'test' | 'review' | 'not-applicable';
  phase: 'candidate' | 'integration';
  sha: string;
  gate: string;
  passed: boolean;
  createdAt: string;
  command: string[];
  exitCode: number;
  log: string;
  digest: string;
  summary: string;
  /**
   * Находки ревью: путь, строка и следствие, а не только краткое изложение.
   * Без них следующая попытка знает, что «что-то не так», но не знает где и
   * что делать, — и круг повторяется с тем же замечанием.
   */
  findings?: {
    severity: string;
    message: string;
    path?: string | null;
    line?: number | null;
    /** ID, выданный controller, и статус находки на момент раунда; нет у прежних записей. */
    id?: string;
    status?: 'open' | 'closed' | 'withdrawn';
  }[];
  /**
   * Раунд ревью кода: номер, вызов reviewer и переходы прежних находок.
   * Невалидный ответ reviewer — отдельная запись `protocol: invalid`, а не отказ
   * по существу. Нет поля — запись прежней версии.
   */
  reviewRound?: NonNullable<import('devcontour-harness').EvidenceRecord['reviewRound']>;
  /**
   * Что именно выполнилось: идентификаторы testcases и их исход. Итоговый код
   * возврата не говорит, проверялось ли заявленное поведение; манифест говорит.
   */
  /**
   * Выполненные testcases. `opaque` — имя изменено redaction или заменено
   * хешем из-за длины: для отображения годится, для подтверждения — нет,
   * иначе `case-[REDACTED]` совпал бы с тестом, которого никто не запускал.
   */
  tests?: { id: string; status: 'passed' | 'failed' | 'skipped'; opaque?: true }[];
  /**
   * Повтор провала gate интеграции на том же SHA (harness): `of` — ID
   * повторённой записи; `flaky` — повтор прошёл, и первый провал вызван
   * средой; `confirmed` — провал подтвердился.
   */
  recheck?: { of: string; outcome: 'flaky' | 'confirmed' };
  /**
   * Манифест обрезан по пределу размера: по нему нельзя судить об отсутствии
   * теста, поэтому подтверждение на уровне testcase по такому evidence не
   * выдаётся.
   */
  testsTruncated?: boolean;
  /**
   * Доказательство генеративной проверки: seed контура и команда повтора,
   * отчёт свойств с контрпримером, а также версии договора, по которому шла
   * проверка, — digest контрактов задачи и blob закреплённых эталона и
   * генератора. Новый эталон — новая ревизия; старое evidence ссылается на
   * свою.
   */
  property?: {
    seed: number;
    reproduce: string;
    report?: import('devcontour-harness').PropertyReport;
    problem?: string;
    contracts: Record<string, string>;
    artifacts: { path: string; blob: string }[];
    /**
     * Уровень доказательства: `manifest` — отчёт сверен с закреплённым
     * манифестом свойств, выборок и корпуса; `legacy` — договор без
     * объявленных свойств, проверены только непустота и самосогласованность
     * отчёта. Нет поля — evidence прежней версии.
     */
    level?: 'manifest' | 'legacy';
    /** Ожидавшаяся проверка: digest манифеста, свойства и закреплённый корпус. */
    manifest?: {
      digest: string;
      properties: string[];
      corpus?: { digest: string; cases: number };
    };
    /** Почему отчёт не подтвердил покрытие; пусто — подтвердил. */
    coverage?: string[];
  };
  /**
   * Действующая версия проверок, под которой получено evidence: digest
   * постановки, контрактов и принятого snapshot корпуса. Evidence другой
   * версии не подтверждает новую.
   */
  checks?: string;
  /**
   * Файлы, скопированные harness по `artifacts` gate: каталог, digest и
   * размер каждого файла и пропущенные с причиной. Нет поля — gate без
   * `artifacts` или запись прежней версии.
   */
  artifactFiles?: NonNullable<import('devcontour-harness').EvidenceRecord['artifactFiles']>;
  /**
   * Основание исполненного условного gate (определение, ресурсы, предпосылки,
   * окружение, версия harness): от его зелёного SHA следующая попытка решает,
   * применим ли gate. Нет поля — gate без `when` или запись прежней версии.
   */
  gateBasis?: string;
  /**
   * Запись интеграции взята из прошедшей записи кандидата при том же дереве
   * (`integrationReuse`): gate на интеграции не исполнялся. Ссылка — ID записи
   * кандидата, его SHA и общее дерево. Нет поля — gate исполнен.
   */
  reusedEvidence?: NonNullable<import('devcontour-harness').EvidenceRecord['reusedEvidence']>;
  /** Почему gate не исполнялся (`kind: 'not-applicable'`): шаблоны и сравненный diff. */
  notApplicable?: GateApplicability;
}
export interface Run {
  /**
   * Вызовы моделей этой попытки записываются учётом: попытка выдана версией с
   * учётом вызовов. Попытка без отметки — до учёта: если модель в ней
   * вызывалась, её стоимость неизвестна. У отмеченной отсутствие записи
   * значит, что вызова не было (например, отказ бюджета до вызова).
   */
  callsRecorded?: true;
  memory?: { revision: string; ids: string[]; digest: string; bytes: number };
  dispatch?: {
    policy: 'fifo-ready-v1';
    at: string;
    eligible: { taskId: string; repositoryId?: string; attempt: number }[];
    activeCount: number;
    concurrency: number;
    inputDigest: string;
  };
  wait?: { approvedAt?: string; readyAt?: string };
  /**
   * Последний переход живости попытки по обходу зависаний controller
   * (`AttemptState.liveness`): пишется только на переходах, поэтому `at` —
   * начало состояния, а не момент последней проверки.
   */
  liveness?: AttemptState['liveness'];
  timings?: {
    id: string;
    stage: string;
    startedAt: string;
    finishedAt?: string;
    outcome?: 'passed' | 'failed';
  }[];
  requiredGates?: string[];
  /** Проверки потребителей попытки — раскрытые списки; требуются на integration. */
  consumers?: {
    repositoryId: string;
    gates: string[];
    /**
     * Что именно проверено: голова целевой ветки потребителя и снимок всех
     * его зависимостей, включая интегрированный результат задачи.
     */
    checked?: {
      sha: string;
      tree: string;
      dependencies: {
        repositoryId: string;
        sha: string;
        tree: string;
        artifacts: { path: string; digest: string }[];
      }[];
      /**
       * Свежесть фактических входов на момент окончания проверки: прочих
       * зависимостей и самого потребителя. Компонент задачи подставлен её
       * интегрированным результатом и в свежесть не входит. Нет полей —
       * попытка прежней версии: свежесть тогда не наблюдалась.
       */
      freshness?: { repositoryId: string; snapshot: string; head: string; fresh: boolean }[];
      observedAt?: string;
    };
  }[];
  /**
   * Версия проверок, под которой выдана попытка: закреплена при claim и не
   * меняется до её конца. Принятие новой версии корпуса ждёт окончания.
   */
  checks?: { effective: string; corpus?: { suite: string; number: number; digest: string } };
  id: string;
  taskId: string;
  repositoryId?: string;
  attempt: number;
  token: string;
  owner: string;
  runtime: RuntimeName;
  reviewer: RuntimeName;
  model?: string;
  reviewerModel?: string;
  effort?: string;
  reviewerEffort?: string;
  policyDigest: string;
  status: 'active' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  phase: TaskStatus;
  startedAt: string;
  finishedAt?: string;
  /**
   * Срок владения. У активной попытки этой версии в документе — метка
   * `ROW_LEASE` (-1), срок держит строка `leases` (D53); чтение через `Store`
   * накладывает срок строки.
   */
  leaseUntil: number;
  /** Версия движка, выдавшего попытку (поле harness). */
  engineVersion?: string;
  worktree?: string;
  baseSha?: string;
  candidateSha?: string;
  integrationSha?: string;
  error?: string;
  /** Отказ окружения: исполнителю не дали работать, попытка не засчитана. */
  blocked?: boolean;
  failureKind?: FailureKind;
  failureFingerprint?: string;
  /*
   * Поля попытки движка harness 0.1.0-alpha.59–alpha.79 (`AttemptState`):
   * хранятся как записал движок (`putAttempt` переносит все ключи схемы).
   */
  /** Причина отказа окружения без повтора (alpha.66, `noRetryEnvironmentCauses`). */
  environmentCause?: import('devcontour-harness').AttemptState['environmentCause'];
  /**
   * Разбор отказа движком (событие `attempt.diagnosed`): причина из полного
   * перечня `environmentCauses` — например `stalled` (зависший исполнитель,
   * alpha.79: класс `environment`), `provider-unreachable` (сеть до
   * провайдера, alpha.81), `writer-environment` (alpha.59) — и засчитан ли
   * отказ. Поле хоста: пишет хранилище DevContour при событии; у попыток
   * прежних версий его нет.
   */
  diagnosed?: { cause: import('devcontour-harness').EnvironmentCause; counted: boolean };
  /** Причина остановки для ведущего (`gate-environment`, `merge-conflict`; alpha.73). */
  leadCause?: import('devcontour-harness').AttemptState['leadCause'];
  /** Исполнитель назвал шаг, закрытый окружением (alpha.59, `writer-environment`). */
  writerBlocked?: boolean;
  writerSummary?: string;
  /** Объявленные свойства, с которыми связан блокирующий отказ попытки. */
  properties?: string[];
  /** Свойства, названные ревьюером, но не объявленные: только для разбора. */
  unboundProperties?: string[];
  /** Классы входов и пары «свойство — класс» отклонившего ревью (движок). */
  inputClasses?: string[];
  classified?: { property: string; inputClass: string }[];
  /** Попытку прервала штатная остановка: задача возвращена в очередь. */
  interrupted?: 'shutdown';
  /** Основание эпизода восстановления при выдаче: постановка и контракты. */
  episodeBasis?: string;
  /** Digest оснований реализации: по нему решается, можно ли взять кандидата. */
  implementationBasis?: string;
  /** Реализация взята у предыдущей попытки, а не написана заново. */
  reusedFrom?: { runId: string; candidateSha: string };
  /**
   * Незавершённые изменения реализации, оборванной по времени. Это черновик,
   * не кандидат: его не проверяли и не ревьюировали. Следующая попытка той же
   * постановки начинает с него, а не с пустого дерева.
   */
  partial?: {
    patch: string;
    digest: string;
    files: string[];
    spec: string;
    contracts: Record<string, string>;
  };
  /** Попытка начала с черновика предыдущей; applied=false — черновик не лёг на базу. */
  continuedFrom?: {
    runId: string;
    /**
     * Источник: незаконченная работа или готовый кандидат. Попытки ранних
     * версий хранят прежние формы — без поля, `timeout` или `review`; их
     * переводит `continuationOf` (harness/projection.ts), запись не меняется.
     */
    kind?: 'unfinished' | 'candidate' | 'timeout' | 'review';
    /** Класс отказа, которым кончилась попытка-источник. */
    reason?: FailureKind;
    /** Постановка или контракты менялись после попытки-источника. */
    respecified?: boolean;
    applied: boolean;
    files: string[];
  };
  evidence: Evidence[];
  context?: {
    id: string;
    version: string;
    repositoryId: string;
    revision: string;
    digest: string;
  }[];
  resources?: Resource[];
  dependencies?: DependencySnapshot[];
  /** Свежесть снимка зависимостей на момент завершения: голова ветки и совпадение. */
  dependencyFreshness?: { repositoryId: string; snapshot: string; head: string; fresh: boolean }[];
  /** Политика вопросов исполнителя, закреплённая при выдаче (движок). */
  inputPolicy?: AttemptState['inputPolicy'];
  /** Решения, которые исполнитель принял сам, с оценкой controller (движок). */
  assumptions?: AttemptState['assumptions'];
  /** Ответ на вопрос, с которым выдана попытка (движок). */
  input?: AttemptState['input'];
  /** Основания, закреплённые при выдаче, в том числе снимок контекста с ответом (движок). */
  pinned?: AttemptState['pinned'];
}
// Ревью контракта — работа с попытками: отклонение оставляет находки, которые
// стоили вызова модели. Без записи в состоянии они живут только файлами на
// диске, и панель показывает пустоту там, где шёл процесс.
/**
 * Воспроизведение из находки ревью: вход, свойство, ожидаемое и фактическое.
 *
 * Контрпример ревьюера переносился в приёмку вручную, по одному, и решение
 * подгонялось под точки. Реестр собирает их по задаче: одно свойство на
 * одном входе — одна запись, сколько бы попыток её ни встретили. Это
 * диагностика, а не проверка: обязательным gate воспроизведение становится
 * только через новую ревизию договора проверки.
 */
export interface Reproduction {
  id: string;
  /** property + hash входа: повтор на том же входе не плодит записей. */
  key: string;
  taskId: string;
  property: string | null;
  input: string;
  /** Класс входов, названный ревьюером; у записей прежних версий нет. */
  inputClass?: string | null;
  inputHash: string;
  expected: string | null;
  actual: string | null;
  command: string[] | null;
  message: string;
  /** Ревьюер утверждает, что запускал воспроизведение. */
  claimed: boolean;
  /** Запуск подтверждён журналом проверок контура, а не словами модели. */
  observed: boolean;
  /**
   * Запуск run_check, на котором подтверждено наблюдение. Замаскированные
   * команды разных запусков могут выглядеть одинаково; различает их id.
   */
  run?: string | null;
  runs: { runId: string; sha: string; contracts: Record<string, string>; at: string }[];
  status: 'proposed';
}
export interface ContractAttempt {
  id: string;
  at: string;
  /** Что ревьюировали: контракт или план задач. */
  subject: string;
  /** Номер попытки для этого предмета: видно, сходится процесс или кружит. */
  attempt: number;
  title: string;
  repositoryId?: string;
  approved: boolean;
  summary: string;
  /** rule — класс находки; `feasibility` — обязательство невыполнимо или неизмеримо. */
  findings: { severity: string; message: string; rule?: string }[];
  /**
   * Исход, отличный от вердикта ревьюера: `incomplete-mapping` — ревью
   * консолидации одобрило смысл, но итог не отобразил всё;
   * `gaps` — полный список пропусков. Редакция не зарегистрирована.
   */
  outcome?: 'incomplete-mapping';
  gaps?: string[];
  /**
   * Сверка отображения консолидации: правила, слитые в другие
   * (`merged into`), и помеченные ID, отображённые ссылкой (`→ reference`).
   * Их держит только суждение ревьюера.
   */
  merged?: { id: string; into: string }[];
  demoted?: string[];
  artifact: string;
  authorRuntime: string;
  reviewerRuntime: string;
}
/** Перенос базы прогонов компонента: от какого SHA к какому. */
export interface BaseMove {
  repositoryId: string;
  from: string;
  to: string;
  /**
   * Начало диапазона неизвестно (остановка «база отстала» без записанной
   * вершины, компонент добавлен после неё): `from` равен `to`, и разбор
   * переноса удерживает его до подтверждения оператора (D42) — пустой
   * диапазон не доказывает, что чувствительные пути не тронуты.
   */
  unknown?: true;
}
export interface DevContourState {
  preparation?: PreparationState;
  team?: { member: string };
  version: 1;
  boards: Board[];
  tasks: Task[];
  contracts: Contract[];
  contractAttempts?: ContractAttempt[];
  reproductions?: Reproduction[];
  runs: Run[];
  changeSets: ChangeSet[];
  /** Выкладки preview проверенных ChangeSet; локальные, в sync не входят. */
  previews?: import('./preview.ts').Preview[];
  /** Одна операция над URL preview за раз — выкладка или откат. */
  previewLock?: import('./preview.ts').PreviewLock;
  leader?: { owner: string; leaseUntil: number };
  paused: boolean;
  /**
   * Кто остановил выдачу: человек, штатная остановка, отказ рантайма или
   * техническое ожидание проверки перенесённой базы, применение конфигурации
   * операцией. Последние два — не решение человека, и панель называет их
   * отдельно.
   */
  pauseReason?: 'operator' | 'shutdown' | 'runtime' | 'base-check' | 'reconfigure';
  /** Операция, поставившая паузу `reconfigure`: снять её может только она. */
  pauseOperation?: string;
  /**
   * Запрос применения конфигурации, который ведёт операция: ожидаемый digest
   * `config.json` и подтверждение процесса, применившего его. Без запроса
   * работающий сервер правки файла не применяет.
   */
  /**
   * Конфигурация, которую применил последний процесс (запуск сервера или
   * подтверждённый запрос операции): digest загруженной конфигурации.
   * Процесс с другой конфигурацией не выдаёт и не принимает попыток.
   */
  appliedConfig?: { digest: string; generation?: number; at: string; by: string };
  reconfigure?: {
    operation: string;
    digest: string;
    requestedAt: string;
    appliedAt?: string;
    appliedBy?: string;
    error?: string;
  };
  /**
   * Технические ожидания, отличные от паузы человека: проверка перенесённой
   * базы, перезакрепление контекста после смены контракта. Они видны рядом с
   * паузой и её не снимают.
   */
  waits?: {
    kind: 'base-check' | 'context-lock';
    detail: string;
    at: string;
    operation?: string;
  }[];
  /**
   * Непроверенный перенос базы при ожидании `base-check`: диапазон каждого
   * компонента с последней проверки (`from` — первая непроверенная база).
   * Автоматическая проверка базы сверяет по нему чувствительные пути (D42).
   * Ожидание принадлежит договору harness, поэтому диапазон хранится рядом
   * с ним и привязан к нему временем постановки (`at` = `waits[].at`):
   * снятое ожидание удаляет диапазон, а ожидание, поставленное без него
   * (прежней версией после отката), чужого диапазона не наследует.
   */
  baseMoves?: { at: string; bases: BaseMove[] };
  /**
   * Паузу `operator` поставил ведущий агент (`queue_set`), а не человек.
   * Привязана ко времени паузы (`at` = `pausedAt`): новая пауза человека,
   * снятие паузы или другая причина отменяют отметку. `reason` — короткая
   * причина паузы от ведущего (`queue_set {"reason"}`, CLI `--reason`), до
   * `PAUSE_REASON_CHARS` знаков; её показывают вид остановки очереди, центр
   * внимания и `session_handoff`.
   */
  pauseActor?: { by: 'lead'; at: string; reason?: string };
  /**
   * Пауза `operator` ведущего по записи движка (`ControlState.pausedBy`,
   * harness alpha.72). DevContour отмечает паузу ведущего своим
   * `pauseActor`; поле хранится, чтобы запись движка не терялась.
   */
  pausedBy?: 'lead';
  /**
   * Классы отказов, держащие выдачу. Их несколько намеренно: временный
   * обрыв и отказ провайдера могут прийти с разных досок, и запомнив
   * только первый, контур снял бы паузу, оставив в силе более строгую
   * причину. Выдача возвращается, когда список пуст.
   */
  pauseFailures?: FailureKind[];
  /**
   * Когда выдачу остановили. По причине это не различить: исходное
   * «очередь ещё не запускали» записано так же, как решение человека.
   * Пауза раньше регистрации работы — часть состояния, из которого её
   * разрешили начать; пауза позже — новое решение, и цикл его не
   * отменяет.
   */
  pausedAt?: string;
  sequence: number;
}
export interface AuditEvent {
  id: number;
  at: string;
  type: string;
  data: unknown;
}
export interface Gate {
  id: string;
  kind: 'check' | 'test';
  command: string[];
  timeoutMs: number;
  report?: { type: 'junit'; path: string };
  /** Генеративная проверка: путь отчёта свойств (см. runner/property.ts). */
  /**
   * Генеративная проверка (см. runner/property.ts). Путь отчёта выбирает
   * контур — каталог вне worktree; `path` принимается для совместимости.
   */
  property?: { path?: string };
  dependsOn?: string[];
  cwd?: string;
  resources?: string[];
  /**
   * Файлы evidence gate задачи (снимки, JSON наблюдений): относительные пути
   * в worktree, 1–16. Harness копирует их после gate, зелёного или красного,
   * в каталог evidence фазы с пределами размера и расширений.
   */
  artifacts?: string[];
  /**
   * Условие применимости gate задачи: gate исполняется, только когда
   * настоящий diff фазы задевает один из шаблонов путей или неявный вход
   * gate; иначе пишется evidence `not-applicable`, которое не PASS.
   * `{ always: true }` (harness 0.1.0-alpha.71) — gate исполняется всегда:
   * применимость по умолчанию облегчённого режима к нему не выводится.
   */
  when?: { paths: string[] } | { always: true };
}
/** Общие поля gate задачи и gate workspace. */
const gateFields = z.object({
  id,
  dependsOn: z.array(id).optional(),
  cwd: relativePath.optional(),
  resources: z.array(id).optional(),
  kind: z.enum(['check', 'test']),
  command: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().positive().default(120000),
  report: z.object({ type: z.literal('junit'), path: z.string().min(1) }).optional(),
  property: z.object({ path: relativePath.optional() }).optional(),
});
/**
 * `artifacts` gate задачи — расширением, а не общим полем: у gate workspace
 * своё поле с другим умолчанием, и общее поле сдвинуло бы его в середину
 * объекта, изменив digest политики прежних проверок. `when` (шаблоны путей
 * harness, `gateWhenSchema`) — тоже только у gate задачи: совместная
 * проверка выбирает gates по затронутым компонентам, а не по путям. Поле без
 * умолчания: конфигурация без него сохраняет прежние digest.
 */
export const gateList = z
  .array(
    gateFields.extend({
      artifacts: z.array(relativePath).min(1).max(16).optional(),
      when: gateWhenSchema.optional(),
    }),
  )
  .min(1);
const bindingFields = z.object({
  runtime: z.enum(['codex', 'claude', 'demo']),
  model: z.string().optional(),
  /**
   * Уровень рассуждения модели. Дешёвая роль (тестировщик по готовому
   * сценарию) не обязана думать так же долго, как исполнитель ядра. Пока
   * поддерживается только codex (`model_reasoning_effort`).
   */
  effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
  toolProfile: z.string().optional(),
});
/**
 * Уровень рассуждения передаётся только codex: у claude поле молча ничего бы
 * не меняло, а конфигурация обещала бы экономию, которой нет. Проверка стоит в
 * схеме, чтобы разбор отказывал раньше записи и коммита конфигурации. Reviewer
 * правила ревью её не проходит: он остаётся на bindingFields.
 */
export const unsupportedEffort = (
  name: string,
  binding: { runtime: string; effort?: string } | undefined,
) =>
  binding?.effort && binding.runtime !== 'codex'
    ? `effort поддерживается только для codex: ${name}`
    : undefined;
export const reviewerBindingSchema = bindingFields.superRefine((binding, ctx) => {
  const message = unsupportedEffort('reviewer', binding);
  if (message) ctx.addIssue({ code: 'custom', message, path: ['effort'] });
});
/**
 * Правило вендора ревью: `different-vendor` (умолчание, прежнее поведение)
 * отклоняет reviewer того же вендора, что исполнитель; `same-vendor-allowed`
 * явно разрешает его — с отдельной ролью, свежей сессией и прежними
 * условиями приёмки.
 */
export const reviewVendorSchema = z.enum(['different-vendor', 'same-vendor-allowed']);
export const roleBindingSchema = bindingFields.extend({
  writePaths: z.array(relativePath).min(1).optional(),
  reviewer: bindingFields.optional(),
  /** Правило вендора ревью кода роли; нет — `review.code.vendor` конфигурации. */
  reviewVendor: reviewVendorSchema.optional(),
  /** Как роль называется в панели: «Мобильный разработчик», а не `mobile`. */
  title: z.string().trim().min(2).max(40).optional(),
  /**
   * Роль реализует общую поверхность, поэтому её задача без утверждённого
   * контракта не принимается. По умолчанию это backend и frontend — те, кто
   * держал общий API до того, как роли стали объявляемыми.
   */
  requiresContract: z.boolean().optional(),
});
/** Роли по ID: имя роли в отказе — как в validateWorkflow. */
export const roleBindingsSchema = z.record(roleId, roleBindingSchema).superRefine((roles, ctx) => {
  for (const [id, binding] of Object.entries(roles))
    for (const [name, value, path] of [
      [id, binding, [id, 'effort']],
      [`${id}.reviewer`, binding.reviewer, [id, 'reviewer', 'effort']],
    ] as const) {
      const message = unsupportedEffort(name, value);
      if (message) ctx.addIssue({ code: 'custom', message, path: [...path] });
    }
});
export const repositorySchema = z.object({
  configFile: relativePath.optional(),
  roles: roleBindingsSchema.optional(),
  reviewer: reviewerBindingSchema.optional(),
  id,
  dependsOn: z.array(id).optional(),
  generatedPaths: z.array(relativePath).optional(),
  environment: environmentSchema.optional(),
  lifecycle: lifecycleSchema.optional(),
  prepare: z.array(stepSchema).optional(),
  dependencyBuild: z.array(stepSchema).optional(),
  dependencyArtifacts: z.array(relativePath).optional(),
  dependencyStore: dependencyStoreSchema.optional(),
  /**
   * false — не ставить зависимости в worktree исполнителя до его работы
   * (по умолчанию контроллер ставит их install-gates под изоляцией gates).
   */
  writerDependencies: z.boolean().optional(),
  /**
   * Генераторы закоммиченных выходов (схема harness): правка входов или
   * инструмента — и controller перестраивает выходы в коммите кандидата,
   * даже когда они лежат в области записи другой роли. Поле без умолчания:
   * компонент без генераторов сохраняет digest политики.
   */
  generators: z.array(generatorSchema).max(MAX_GENERATORS).optional(),
  preflight: z.array(stepSchema).optional(),
  forge: forgeSchema.optional(),
  name: z.string().min(1),
  kind: z.enum(['product', 'library']).default('product'),
  path: z.string().min(1),
  targetBranch: z
    .string()
    .regex(/^devcontour\/[a-zA-Z0-9/_-]+$/)
    .default('devcontour/accepted'),
  gates: gateList,
  gateGroups: gateGroups.optional(),
  protectedPaths: z
    .array(z.string().min(1))
    .default(['.github/', '.githooks/', 'package.json', 'package-lock.json']),
});
export type Repository = z.infer<typeof repositorySchema>;
export const workspaceGateSchema = gateFields.extend({
  repositoryId: id,
  artifacts: z.array(z.string().min(1)).default([]),
  // Явный отказ вместо молчаливого удаления ключа: автор не должен считать
  // совместную проверку условной, когда она исполняется всегда.
  when: gateWhenSchema.optional().refine((value): boolean => value === undefined, {
    error:
      'when поддерживается только у gates компонента: совместная проверка выбирает gates по затронутым компонентам',
  }),
});
export interface WorkspaceEvidence {
  /** Сколько выполнялся gate совместной проверки; нет у прежних записей. */
  durationMs?: number;
  gate: string;
  passed: boolean;
  command: string[];
  exitCode: number;
  log: string;
  digest: string;
  summary: string;
  artifacts: { path: string; digest: string }[];
}
export interface ComponentImpact {
  changed: string[];
  affected: string[];
  gateIds: string[];
  mode: 'all' | 'affected';
  reason: string;
  baseline?: string;
}
export interface Verification {
  productRelease?: import('./product-map.ts').ProductReleaseProof;
  id: string;
  token: string;
  leaseUntil: number;
  /** Версия движка, начавшего проверку; у проверок прежних версий нет. */
  engineVersion?: string;
  startedAt: string;
  finishedAt?: string;
  status: 'active' | 'passed' | 'failed';
  policyDigest: string;
  specDigest: string;
  tasks: Task[];
  boards: { id: string; title: string; revision: number }[];
  manifest?: Record<string, { sha: string; tree: string }>;
  manifestDigest?: string;
  impact?: ComponentImpact;
  evidence: WorkspaceEvidence[];
  error?: string;
  /**
   * Движок отметил проверку прерванной до первого gate: в предел
   * совместных проверок набора она не засчитывается. Прежние движки поля
   * не пишут.
   */
  interrupted?: boolean;
}
export interface ChangeSet {
  releaseId?: string;
  id: string;
  title: string;
  description: string;
  boardIds: string[];
  createdAt: string;
  supersedes?: string;
  verifications: Verification[];
  deliveries?: Delivery[];
  acceptance?: {
    at: string;
    verificationId: string;
    digest: string;
    approval: Approval;
    deliveryId?: string;
    /** Локальный снимок завершённых проверок при приёмке; в Git не переносится. */
    jointBudgetCheckpoint?: JointBudgetCheckpoint;
  };
}

/** Предел расходов (USD) и времени вызовов моделей; хотя бы одно поле. */
const budgetLimit = z
  .object({
    usd: z.number().positive().optional(),
    timeMs: z.number().int().positive().optional(),
  })
  .strict()
  .refine((l) => l.usd !== undefined || l.timeMs !== undefined, 'Задайте usd или timeMs');
export const budgetsSchema = z
  .object({
    task: budgetLimit.optional(),
    board: budgetLimit.optional(),
    workspace: budgetLimit.optional(),
    /**
     * Что делать, когда в области бюджета есть вызов с неизвестной стоимостью:
     * `stop` — бюджет не определён, выдача и вызовы в области останавливаются;
     * `continue` — продолжать по нижней границе с предупреждением.
     */
    onUnknown: z.enum(['stop', 'continue']).default('stop'),
  })
  .strict();
/** Тарифы: одна запись на runtime/model/effectiveAt. */
export const pricesSchema = z
  .array(priceSchema)
  .max(100)
  .refine(
    (prices) =>
      new Set(prices.map((p) => JSON.stringify([p.runtime, p.model, Date.parse(p.effectiveAt)])))
        .size === prices.length,
    'Duplicate tariff effectiveAt',
  );
const reviewRuleConfig = z
  .object({
    /** Reviewer этого вида ревью; нет — общий `reviewer` (у плана и контракта — прежний выбор). */
    reviewer: bindingFields.optional(),
    vendor: reviewVendorSchema.optional(),
  })
  .strict();
/**
 * `stallSweep` в config.json: поля как у политики harness, без подстановки
 * умолчаний (политика получает только заданное). Сообщение называет
 * действующее значение незаданного поля: заданный один `quietMs: 20000`
 * отклоняется из-за `intervalMs` по умолчанию (30000), и без этого
 * пояснения причина была бы непонятна.
 */
const stallSweepConfigSchema = z
  .strictObject({
    intervalMs: z.number().int().min(1000).max(600_000).optional(),
    quietMs: z.number().int().positive().max(86_400_000).optional(),
    stalledMs: z.number().int().positive().max(86_400_000).optional(),
    action: z.enum(['stop', 'report']).optional(),
  })
  .superRefine((value, ctx) => {
    const effective = { ...DEFAULT_STALL_SWEEP, ...value };
    const named = (key: 'intervalMs' | 'quietMs' | 'stalledMs') =>
      value[key] === undefined
        ? `${key} по умолчанию (${DEFAULT_STALL_SWEEP[key]})`
        : `${key} (${value[key]})`;
    if (effective.quietMs >= effective.stalledMs)
      ctx.addIssue({
        code: 'custom',
        path: ['quietMs'],
        message: `stallSweep: ${named('quietMs')} должен быть меньше, чем ${named('stalledMs')}`,
      });
    if (effective.intervalMs > effective.quietMs)
      ctx.addIssue({
        code: 'custom',
        path: ['intervalMs'],
        message: `stallSweep: ${named('intervalMs')} не может быть больше, чем ${named('quietMs')}: иначе «без движения» не заметить вовремя; задайте intervalMs не больше quietMs`,
      });
  });
export const configSchema = z.object({
  /**
   * Правила ревью кода, плана и контракта. Нет поля — прежнее поведение:
   * reviewer другого вендора.
   */
  review: z
    .object({
      code: reviewRuleConfig.optional(),
      plan: reviewRuleConfig.optional(),
      contract: reviewRuleConfig.optional(),
    })
    .strict()
    .optional(),
  budgets: budgetsSchema.optional(),
  prices: pricesSchema.default([]),
  memoryPolicy: z
    .object({ maxBytes: z.number().int().min(0).max(24000).default(8000) })
    .default({ maxBytes: 8000 }),
  signalPolicy: z
    .object({ maxActionsPerHour: z.number().int().min(1).max(100).default(10) })
    .default({ maxActionsPerHour: 10 }),
  version: z.literal(1),
  name: z.string().min(1),
  environment: environmentSchema.optional(),
  lifecycle: lifecycleSchema.optional(),
  prepare: z.array(stepSchema).optional(),
  workspaceLifecycle: lifecycleSchema.optional(),
  toolProfiles: z.record(z.string(), toolProfileSchema).default({}),
  completionMode: z.enum(['local', 'remote']).default('local'),
  forgeConnections: z.record(z.string(), forgeConnectionSchema).default({}),
  storage: z.enum(['central', 'component']).default('central'),
  workspaceRoot: z.string().optional(),
  workspaceMode: z.enum(['embedded', 'separate']).optional(),
  contextPacks: z.array(contextPackSchema).default([]),
  resources: z.array(resourceSchema).default([]),
  resourceDatabase: z.string().optional(),
  /**
   * Корень рабочих деревьев попыток и проверок (абсолютный путь). Без него —
   * кэш пользователя вне дерева (`src/runner/checkout-root.ts`).
   */
  checkoutRoot: z.string().optional(),
  verificationMode: z.enum(['all', 'affected']).default('all'),
  generatedPaths: z.array(relativePath).default([]),
  repositories: z.array(repositorySchema).default([]),
  workspaceGates: z.array(workspaceGateSchema).default([]),
  preview: previewSchema.optional(),
  repository: z.string().min(1),
  targetBranch: z
    .string()
    .regex(/^devcontour\/[a-zA-Z0-9/_-]+$/)
    .default('devcontour/accepted'),
  mode: z.enum(['local', 'demo']).default('local'),
  approvalMode: z.enum(['agent', 'operator']).default('agent'),
  /**
   * Язык текстов шага DevContour в пакете передачи (`host.next.detail`) и
   * указания ведущему агенту в карточке центра внимания. Нет поля —
   * английский, тексты прежние; новая конфигурация setup пишет `ru`.
   * Команды, JSON, id и пути — как есть на любом языке. Не входит в политику
   * исполнения (план не переутверждается) и не применяется `config-apply`:
   * действует после перезапуска `serve`.
   */
  hintLocale: z.enum(['en', 'ru']).optional(),
  concurrency: z.number().int().min(1).max(4).default(2),
  leaseMs: z.number().int().min(5000).default(30000),
  runTimeoutMs: z.number().int().min(1000).default(900000),
  /**
   * Обход зависших попыток controller (`stallSweep` политики harness):
   * интервал обхода, пороги quiet и stalled и действие (`report` — только
   * сообщить, `stop` — остановить попытку отказом stalled). Нет поля —
   * умолчания harness (30 с, 3 мин, 10 мин, report). Эксплуатационный предел:
   * план не переутверждается, digest исполнения не меняется.
   */
  stallSweep: stallSweepConfigSchema.optional(),
  /**
   * Нижний предел срока каждой проверки (`gateTimeoutFloorMs` политики
   * harness): проверка исполняется со сроком не меньше этого, даже если её
   * `timeoutMs` короче. Короткий срок быстрой проверки под нагрузкой хоста
   * срывался и сжигал попытку. Ограничен сверху (10 мин); нет поля — сроки
   * проверок как объявлены, digest исполнения прежний. Эксплуатационный
   * предел: план не переутверждается.
   */
  gateTimeoutFloorMs: z.number().int().min(1000).max(600000).optional(),
  /**
   * Перенос evidence кандидата на интеграцию (`integrationReuse` политики
   * harness): если дерево integration-коммита равно дереву кандидата (target
   * не сдвинулся), gates и ревью, прошедшие на кандидате, на интеграции не
   * исполняются — пишутся записью «взято из кандидата». Поле workspace (обе
   * формы конфигурации). Нет поля — умолчание облегчённого режима harness
   * (alpha.71): перенос включён, digest политики прежний. `off` — каждый
   * gate и ревью исполняются на интеграции; поле входит в digest исполнения,
   * и его смена требует повторного утверждения планов.
   */
  integrationReuse: z.enum(['identical-tree', 'off']).optional(),
  /**
   * Вопросы исполнителя (`inputPolicy` политики harness): порог серьёзности
   * 1–10, с которого writer останавливается и спрашивает, 11 — автономный
   * режим без остановок; `criticalPaths` — пути, изменение которых делает
   * вопрос критическим. Нет поля — умолчание harness (7, без путей), digest
   * конфигурации прежний. Эксплуатационный ключ: план не переутверждается,
   * порог закрепляется в попытке при выдаче и действует со следующей.
   */
  inputPolicy: z
    .strictObject({
      threshold: z.number().int().min(1).max(11),
      criticalPaths: z.array(relativePath).max(50).optional(),
    })
    .optional(),
  // Проверки, которые ревьюер запускает сам: предел одной команды, общий
  // бюджет и резерв срока ревью на заключение. Бюджет и резерв сверх того
  // ограничены сроком фазы (см. probeLimits).
  reviewProbes: z
    .object({
      commandTimeoutMs: z.number().int().min(1000).default(120000),
      budgetMs: z.number().int().min(1000).default(600000),
      reserveMs: z.number().int().min(0).default(120000),
    })
    .default({ commandTimeoutMs: 120000, budgetMs: 600000, reserveMs: 120000 }),
  // Пределы закрепления артефактов договора: файл, сумма и текст для
  // ревьюера — раздельно. Полный объект закрепляется по digest, ревьюер
  // получает манифест и выборку.
  contractArtifacts: z
    .object({
      maxFileBytes: z
        .number()
        .int()
        .min(1024)
        .max(512 * 1024 * 1024)
        .default(16 * 1024 * 1024),
      maxTotalBytes: z
        .number()
        .int()
        .min(1024)
        .max(2 * 1024 * 1024 * 1024)
        .default(64 * 1024 * 1024),
      reviewTextBytes: z.number().int().min(10000).max(2_000_000).default(400000),
    })
    .refine((l) => l.maxFileBytes <= l.maxTotalBytes, {
      message: 'contractArtifacts.maxFileBytes не может превышать maxTotalBytes',
    })
    .default({
      maxFileBytes: 16 * 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      reviewTextBytes: 400000,
    }),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  // Кандидат предыдущей попытки берётся вместо новой реализации, если та
  // попытка отказала не по коду, а все основания совпали. Выключение
  // возвращает прежнее поведение: каждая попытка пишет код с нуля.
  reuseImplementation: z.boolean().default(true),
  // Сколько раз ведущий цикл вправе сам починить упавшую задачу доски,
  // прежде чем позвать человека. Предел общий на доску, а не на задачу:
  // локально допустимые повторы складываются, и без общего потолка доска
  // из пятнадцати задач может занять пятнадцать бюджетов подряд.
  repairBudget: z.number().int().min(0).max(50).default(6),
  // Изоляция исполнителя, ревьюера и проверок. `os` — песочница ОС: запись
  // только в свой worktree, база контура и учётные данные закрыты, внешняя
  // сеть — только перечисленные домены. `none` снимает изоляцию проверок и
  // должен быть выбран явно: молчаливого отката без песочницы нет.
  isolation: z
    .object({
      mode: z.enum(['os', 'none']).default('os'),
      domains: z.array(z.string().min(1).max(253)).max(100).default([]),
    })
    .default({ mode: 'os', domains: [] }),
  // Одна форма привязки роли на весь конфиг: два описания одного и того же
  // расходятся, и роль, объявленная компонентом, начинает уметь не то, что
  // роль, объявленная workspace.
  roles: roleBindingsSchema,
  reviewer: reviewerBindingSchema,
  gates: gateList,
  gateGroups: gateGroups.optional(),
  protectedPaths: z
    .array(z.string().min(1))
    .default(['.github/', '.githooks/', 'devcontour.config.json']),
  packs: z
    .array(
      z.object({
        id,
        version: z.string(),
        capabilities: z.array(z.string()),
        source: z.strictObject({ repositoryId: id, path: relativePath }).optional(),
      }),
    )
    .default([]),
});
export type Config = z.infer<typeof configSchema>;
export const emptyState = (): DevContourState => ({
  version: 1,
  boards: [],
  tasks: [],
  contracts: [],
  runs: [],
  changeSets: [],
  paused: true,
  sequence: 0,
});
export class DomainError extends Error {
  constructor(
    message: string,
    readonly status = 409,
    /** Машиночитаемые подробности отказа: код причины, актуальная версия. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
/**
 * Отказ окружения, а не задачи: исполнителю не дали работать. Незалогиненный
 * runtime, незакреплённый пакет контекста, недоступный ресурс — задача при этом
 * ни разу не была попробована, и попытка ей не засчитывается. Иначе бюджет
 * попыток сгорает на неполадках контура, и задача блокируется, ни разу не
 * дойдя до исполнителя.
 */
/** Отказ окружения до начала работы: класс отказа harness, попытка не засчитывается. */
export { BlockedError } from 'devcontour-harness/contracts';

export function requireValue<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new DomainError(message, 404);
  return value;
}
