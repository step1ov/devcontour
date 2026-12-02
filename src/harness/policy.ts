// Конфигурация DevContour в форме политики исполнения harness.
//
// Политика — нейтральное описание того, кто пишет и проверяет, какими gates и
// в какой изоляции. Её строит хост из своей конфигурации: поля продукта
// (context packs, память, forge, предпросмотр, Delivery) в неё не входят и
// остаются у DevContour. Значение, которое договор harness не принимает,
// — явный отказ с указанием поля, а не молчаливая подмена.
import {
  DEFAULT_INPUT_POLICY,
  HarnessError,
  digestOf,
  executionPolicySchema,
  forOperator,
  leadAnswerBasis,
  policyIssues,
  selectReviewer,
  type ExecutionPolicy,
  type InputPolicy,
  type InputRequest,
} from 'devcontour-harness';
import type { Config, Repository } from '../core/model.ts';
import { repositories } from '../core/repositories.ts';

type Binding = {
  runtime: 'codex' | 'claude' | 'demo';
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh';
  toolProfile?: string;
};
type Gate = Repository['gates'][number];

/**
 * Правило ответов ведущего на блокирующие вопросы исполнителя
 * (`inputPolicy.leadAnswers` политики harness). В `approvalMode: agent`
 * владелец доверил ведущему технические решения: технический вопрос
 * (`impact: technical`, без минимумов, серьёзность до 9) ведущий решает сам с
 * записанной причиной. Вопрос, меняющий результат для пользователя (или без
 * `impact`), и критический — только владельцу в панели. В режиме `operator`
 * правила нет: на все блокирующие вопросы отвечает владелец. Поле не входит
 * ни в `executionDigest`, ни в утверждаемую часть политики.
 */
export const LEAD_ANSWERS = {
  maxSeverity: 9,
  technical: true,
  // Облегчённый режим (harness alpha.72/74) без поля отдал бы ведущему и
  // технические вопросы с минимумом `declared` в областях `internal` и
  // `migration`. Пустой список — прежнее правило DevContour: технический
  // вопрос с любым минимумом — владельцу. Одно правило у движка и у
  // маршрутизации DevContour (`leadDecides`).
  technicalAreas: [],
} as const satisfies NonNullable<InputPolicy['leadAnswers']>;
/**
 * Правило ответов ведущего в политике. В режиме `operator` — явный отказ
 * (`technical: false`): без поля облегчённый режим harness (alpha.72) сам
 * отдал бы ведущему технические вопросы, минуя панель владельца.
 */
export const leadAnswersOf = (config: Pick<Config, 'approvalMode'>) =>
  config.approvalMode === 'agent'
    ? { ...LEAD_ANSWERS, technicalAreas: [...LEAD_ANSWERS.technicalAreas] }
    : undefined;
const policyLeadAnswers = (config: Pick<Config, 'approvalMode'>) =>
  leadAnswersOf(config) ?? { technical: false as const };

/**
 * Режим harness DevContour (alpha.69, решение владельца 2026-12-02): явно
 * облегчённый — исполнитель и gates на хосте, граница записи вместо
 * песочницы ОС; поток — прежний `works` (тонкого режима и solo в DevContour
 * нет). Явное поле, а не умолчание: получатель receipt в другом clone
 * переносит записи интеграции только при явном `light` (`integrationReuseOn`).
 * В digest исполнения и границы harness поле не входит, в утверждаемую
 * часть политики DevContour — тоже (`operational`).
 */
export const HARNESS_MODE = 'light' as const;

/**
 * Решает ли ведущий запрос сам (ответ, снятие, замена). Неблокирующий запрос
 * (follow-up, вопрос ниже порога) — прежнее правило: без минимумов в режиме
 * `agent`. Блокирующий вопрос — правило движка (`leadAnswerBasis`) с
 * `LEAD_ANSWERS`: только технический.
 */
export function leadDecides(
  config: Pick<Config, 'approvalMode'>,
  request: Pick<InputRequest, 'kind' | 'blocking' | 'effectiveSeverity' | 'floors' | 'question'>,
) {
  const leadAnswers = leadAnswersOf(config);
  if (!leadAnswers) return false;
  if (!forOperator(request)) return request.floors.length === 0;
  return leadAnswerBasis(request, { leadAnswers }) === 'technical';
}

/** Runtime DevContour `demo` — управляемый runtime `fixture` harness. */
export const harnessRuntime = (runtime: string) => (runtime === 'demo' ? 'fixture' : runtime);

/**
 * Назначение runtime. Профиль инструментов без явного имени — прежнее правило
 * DevContour: профиль `<runtime>` исполнителя и `<runtime>-review` ревьюера,
 * если он объявлен.
 */
function binding(config: Config, b: Binding, review: boolean) {
  const fallback = `${b.runtime}${review ? '-review' : ''}`;
  const toolProfile = b.toolProfile ?? (config.toolProfiles[fallback] ? fallback : undefined);
  return {
    runtime: harnessRuntime(b.runtime) as 'codex' | 'claude' | 'fixture',
    ...(b.model ? { model: b.model } : {}),
    ...(b.effort ? { effort: b.effort } : {}),
    ...(toolProfile ? { toolProfile } : {}),
  };
}

function gate(g: Gate) {
  return {
    id: g.id,
    kind: g.kind,
    command: g.command,
    timeoutMs: g.timeoutMs,
    ...(g.report ? { report: g.report } : {}),
    ...(g.property ? { property: g.property } : {}),
    ...(g.dependsOn ? { dependsOn: g.dependsOn } : {}),
    ...(g.cwd ? { cwd: g.cwd } : {}),
    ...(g.resources ? { resources: g.resources } : {}),
    // У gate workspace по умолчанию пустой список: пустой не передаётся,
    // иначе менялся digest политики прежних попыток и gate задачи не проходил
    // схему harness (1–16 путей).
    ...(g.artifacts?.length ? { artifacts: g.artifacts } : {}),
    // Условие применимости — только когда объявлено: gate без него сохраняет
    // прежние digest политики и согласований.
    ...(g.when ? { when: g.when } : {}),
  };
}

/**
 * Режим управляемых runtime. Конфигурацию с demo вне demo mode отклоняет
 * проверка DevContour при загрузке; политика следует назначениям, которые
 * действительно используются: управляемый runtime никогда не идёт под
 * режимом live, и результат не выдаётся за проверку живой модели.
 */
function fixtureMode(config: Config) {
  if (config.mode === 'demo') return true;
  const bindings: { runtime: string; reviewer?: { runtime: string } }[] = [
    config.reviewer,
    ...Object.values(config.roles),
    ...repositories(config).flatMap((r) => [
      ...(r.reviewer ? [r.reviewer] : []),
      ...Object.values(r.roles ?? {}),
    ]),
    ...(['code', 'plan', 'contract'] as const).flatMap((k) =>
      config.review?.[k]?.reviewer ? [config.review[k].reviewer] : [],
    ),
  ];
  return bindings.some((b) => b.runtime === 'demo' || b.reviewer?.runtime === 'demo');
}

/**
 * Правило вендора ревью: явное из конфигурации, иначе прежнее поведение —
 * другой вендор. В demo mode исполнитель и ревьюер `demo` (оба — управляемый
 * runtime) допускались и раньше: правило сохраняет это явно.
 */
function ruleVendor(
  config: Config,
  explicit: 'different-vendor' | 'same-vendor-allowed' | undefined,
  reviewer: Binding,
) {
  return (
    explicit ??
    (fixtureMode(config) && reviewer.runtime === 'demo'
      ? 'same-vendor-allowed'
      : 'different-vendor')
  );
}

type RoleConfig = Config['roles'][string];
/**
 * Роль. Ревью кода роли — её ревьюер; правило вендора роли без своего
 * ревьюера относится к ревьюеру, который она получила бы (`fallback`).
 */
function role(config: Config, id: string, r: RoleConfig, fallback: Binding) {
  const reviewer = r.reviewer ?? (r.reviewVendor ? fallback : undefined);
  return {
    writer: binding(config, r, false),
    ...(r.writePaths ? { writePaths: r.writePaths } : {}),
    ...(reviewer
      ? {
          review: {
            reviewer: binding(config, reviewer, true),
            vendor: ruleVendor(config, r.reviewVendor ?? config.review?.code?.vendor, reviewer),
          },
        }
      : {}),
    requiresContract: r.requiresContract ?? ['backend', 'frontend'].includes(id),
  };
}

/**
 * Политика исполнения из конфигурации DevContour. Роли, переопределённые
 * компонентом, становятся ролями репозитория; ревьюер компонента — его ревью
 * кода по умолчанию. Ревью плана и контракта — `review.plan/contract`
 * конфигурации, без них — общий ревьюер.
 */
/**
 * Gate-заглушка политики технического ревью. Ревью плана и контракта не
 * исполняет gates репозиториев, а договор политики требует хотя бы один test
 * gate с JUnit:
 * workspace без test gate (как и прежде) остаётся пригодным для ревью.
 * Заглушка никогда не запускается и в исполнение задач не попадает.
 */
const reviewOnlyGate = {
  id: 'technical-review-only',
  kind: 'test' as const,
  command: ['true'],
  timeoutMs: 1000,
  report: { type: 'junit' as const, path: '.technical-review-only.xml' },
};

export function policyFromConfig(
  config: Config,
  options: { purpose?: 'execution' | 'review' } = {},
): ExecutionPolicy {
  const forReview = options.purpose === 'review';
  const reviewRule = (kind: 'code' | 'plan' | 'contract', reviewer?: Binding) => {
    const vendor = config.review?.[kind]?.vendor;
    // Ревью плана и контракта без своего ревьюера — прежнее правило DevContour:
    // живой runtime другого вендора, чем автор (модель общего ревьюера — если
    // это он). Выражено явным упорядоченным списком [codex, claude], а не
    // неявным «противоположным runtime»: при авторе claude берётся codex,
    // при авторе codex — claude.
    if (kind !== 'code' && !reviewer && !config.review?.[kind]?.reviewer) {
      // Учебный режим (demo mode) с учебным ревьюером: живой CLI не
      // вызывается. Ревью ответа на вопрос demo-ревьюер одобряет
      // детерминированно, прочие предметы отклоняет. Только политика ревью
      // (`purpose: 'review'`): политика исполнения и её digest прежние.
      if (forReview && config.mode === 'demo' && config.reviewer.runtime === 'demo')
        return {
          reviewer: binding(config, config.reviewer, true),
          vendor: vendor ?? 'same-vendor-allowed',
        };
      const live = (runtime: 'codex' | 'claude') =>
        binding(config, config.reviewer.runtime === runtime ? config.reviewer : { runtime }, true);
      return {
        reviewer: live('codex'),
        alternates: [live('claude')],
        vendor: vendor ?? 'different-vendor',
      };
    }
    const selected = reviewer ?? config.review?.[kind]?.reviewer ?? config.reviewer;
    return {
      reviewer: binding(config, selected, true),
      vendor: ruleVendor(config, vendor, selected),
    };
  };
  const raw = {
    policyVersion: 1,
    mode: fixtureMode(config) ? 'fixture' : 'live',
    repositories: repositories(config).map((r) => ({
      id: r.id,
      path: r.path,
      kind: r.kind,
      targetRef: 'refs/heads/' + r.targetBranch,
      dependsOn: r.dependsOn ?? [],
      gates: forReview ? [reviewOnlyGate] : r.gates.map(gate),
      ...(r.gateGroups && !forReview ? { gateGroups: r.gateGroups } : {}),
      protectedPaths: r.protectedPaths,
      generatedPaths: r.generatedPaths ?? [],
      ...(r.environment ? { environment: r.environment } : {}),
      ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}),
      prepare: r.prepare ?? [],
      dependencyBuild: r.dependencyBuild ?? [],
      dependencyArtifacts: r.dependencyArtifacts ?? [],
      ...(r.dependencyStore ? { dependencyStore: r.dependencyStore } : {}),
      ...(r.writerDependencies === false ? { writerDependencies: false } : {}),
      // Только объявленные и только для исполнения: ревью ничего не строит,
      // а политика без генераторов сохраняет прежний digest.
      ...(r.generators?.length && !forReview ? { generators: r.generators } : {}),
      preflight: r.preflight ?? [],
      ...(r.roles
        ? {
            roles: Object.fromEntries(
              Object.entries(r.roles).map(([id, b]) => [
                id,
                role(config, id, b, r.reviewer ?? config.reviewer),
              ]),
            ),
          }
        : {}),
      ...(r.reviewer ? { review: reviewRule('code', r.reviewer) } : {}),
    })),
    roles: Object.fromEntries(
      Object.entries(config.roles).map(([id, b]) => [id, role(config, id, b, config.reviewer)]),
    ),
    review: {
      code: reviewRule('code'),
      plan: reviewRule('plan'),
      contract: reviewRule('contract'),
    },
    workspaceGates: (forReview ? [] : config.workspaceGates).map((g) => ({
      ...gate(g),
      repositoryId: g.repositoryId,
      artifacts: g.artifacts,
    })),
    ...(config.workspaceLifecycle ? { workspaceLifecycle: config.workspaceLifecycle } : {}),
    verificationMode: config.verificationMode,
    approvalMode: config.approvalMode,
    isolation: config.isolation,
    toolProfiles: config.toolProfiles,
    ...(config.environment ? { environment: config.environment } : {}),
    ...(config.lifecycle ? { lifecycle: config.lifecycle } : {}),
    resources: config.resources,
    concurrency: config.concurrency,
    leaseMs: config.leaseMs,
    runTimeoutMs: config.runTimeoutMs,
    ...(config.stallSweep ? { stallSweep: config.stallSweep } : {}),
    ...(config.gateTimeoutFloorMs ? { gateTimeoutFloorMs: config.gateTimeoutFloorMs } : {}),
    // Перенос evidence кандидата — только заданный: без поля digest прежний.
    ...(config.integrationReuse ? { integrationReuse: config.integrationReuse } : {}),
    // Правило ответов ведущего — всегда явное: см. `policyLeadAnswers`.
    inputPolicy: {
      threshold: config.inputPolicy?.threshold ?? DEFAULT_INPUT_POLICY.threshold,
      criticalPaths: config.inputPolicy?.criticalPaths ?? [],
      leadAnswers: policyLeadAnswers(config),
    },
    // Восстановление после отказов — прежнее правило DevContour (решение
    // человека при исчерпании попыток, без шлюза диагностики): без поля
    // harness (alpha.66) вывел бы `mode: lead` из технических ответов
    // ведущего в режиме `agent`, и выдача отказывала бы
    // `DIAGNOSIS_REQUIRED` до `harness diagnose`, которого DevContour не
    // вызывает. Поле не входит в `executionDigest`.
    recovery: { mode: 'user' },
    harnessMode: HARNESS_MODE,
    reviewProbes: config.reviewProbes,
    maxAttempts: config.maxAttempts,
    repairBudget: config.repairBudget,
    reuseImplementation: config.reuseImplementation,
    ...(config.budgets
      ? {
          budgets: {
            ...(config.budgets.task ? { work: config.budgets.task } : {}),
            ...(config.budgets.board ? { group: config.budgets.board } : {}),
            ...(config.budgets.workspace ? { total: config.budgets.workspace } : {}),
            onUnknown: config.budgets.onUnknown,
          },
        }
      : {}),
    prices: config.prices,
  };
  const parsed = executionPolicySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HarnessError(
      'INVALID_INPUT',
      `Конфигурация DevContour не выражается политикой harness: ${first?.path.join('.') || '—'} — ${first?.message ?? ''}`,
    );
  }
  const issues = policyIssues(parsed.data);
  if (issues.length)
    throw new HarnessError(
      'INVALID_INPUT',
      `Конфигурация DevContour не выражается политикой harness: ${issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

/**
 * Кто проведёт ревью плана или контракта автора по текущей конфигурации — по
 * тому же правилу harness, по которому движок выбирает reviewer (`demo` —
 * своим именем). Без допущения «противоположного runtime»: ревьюер может быть
 * назван явно или быть того же вендора, если это разрешено. Отказ правила —
 * `undefined`: показывать нечего, вызов откажет до модели.
 */
export function technicalReviewer(
  config: Config,
  kind: 'plan' | 'contract',
  author: 'codex' | 'claude',
): { runtime: string; sameVendor: boolean } | undefined {
  try {
    const choice = selectReviewer(policyFromConfig(config, { purpose: 'review' }), kind, {
      runtime: author,
    });
    return choice.ok
      ? {
          runtime: choice.reviewer.runtime === 'fixture' ? 'demo' : choice.reviewer.runtime,
          sameVendor: choice.sameVendor,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Независимо ли ревью `reviewer` для автора `author` по правилу вида `kind`,
 * настроенному сейчас: другой runtime — да; тот же — только если это правило
 * (`review.<kind>`) само выбирает автору ревьюера того же вендора и именно
 * этого runtime (`same-vendor-allowed`). Правило читается в момент вызова:
 * возврат к `different-vendor` снова отклоняет одобрения одного runtime.
 * Записи одобрения хранят только runtime, поэтому сверяется вендор, а не сессия.
 */
export function independentReviewer(
  config: Config,
  kind: 'plan' | 'contract',
  author: 'codex' | 'claude',
  reviewer: string,
) {
  if (author !== reviewer) return true;
  const chosen = technicalReviewer(config, kind, author);
  return chosen?.sameVendor === true && chosen.runtime === reviewer;
}

/**
 * Часть политики исполнения, которую утверждает ревью плана (D43): что и
 * как исполняется и проверяется — gates, роли с областями записи, ревьюеры и
 * правила вендора, защищённые и генерируемые пути, окружение, изоляция,
 * инструменты. Эксплуатационные пределы (параллельность, сроки, попытки,
 * бюджеты, цены, ресурсы хоста, режим согласования, повторное использование
 * кандидата) план не меняют, и их правка повторного утверждения не требует.
 */
const operational = new Set([
  'concurrency',
  'leaseMs',
  'runTimeoutMs',
  'stallSweep',
  // Нижний предел срока проверок — эксплуатационный: что и чем проверяется,
  // он не меняет.
  'gateTimeoutFloorMs',
  // Порог вопросов исполнителя закрепляется в попытке и действует со
  // следующей: план он не меняет.
  'inputPolicy',
  'reviewProbes',
  'maxAttempts',
  'repairBudget',
  'budgets',
  'prices',
  'resources',
  'approvalMode',
  'reuseImplementation',
  // Режим harness и правило восстановления (alpha.66/69) — надзор, а не
  // условие исполнения: у harness они вне `executionDigest`, и их запись в
  // политику не требует нового утверждения плана.
  'harnessMode',
  'recovery',
]);
export function approvalPolicyDigest(config: Config) {
  const approved = Object.fromEntries(
    Object.entries(policyFromConfig(config)).filter(([key]) => !operational.has(key)),
  );
  return digestOf({ approvalPolicy: 1, ...approved });
}
