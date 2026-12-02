import {
  DomainError,
  unsupportedEffort,
  type Config,
  type Gate,
  type TaskInput,
  type DevContourState,
  type Verification,
} from './model.ts';
import { createHash } from 'node:crypto';
import {
  generatorIssues,
  pathsOverlap,
  whenPaths,
  type GeneratorPolicy,
} from 'devcontour-harness/contracts';
import {
  codeReviewVendor,
  repositories,
  repository,
  roleBinding,
  reviewerBinding,
  declaredRoles,
  expandGates,
  dependsOnRepository,
} from './repositories.ts';

export function orderedGates<T extends Gate>(gates: T[]): T[] {
  const byId = new Map(gates.map((g) => [g.id, g]));
  if (byId.size !== gates.length) throw new DomainError('Gate ids должны быть уникальны');
  const active = new Set<string>(),
    seen = new Set<string>(),
    ordered: T[] = [];
  const visit = (id: string) => {
    if (active.has(id)) throw new DomainError('Цикл зависимостей gates: ' + id);
    if (seen.has(id)) return;
    const gate = byId.get(id);
    if (!gate) throw new DomainError('Неизвестная зависимость gate: ' + id);
    active.add(id);
    for (const parent of gate.dependsOn ?? []) visit(parent);
    active.delete(id);
    seen.add(id);
    ordered.push(gate);
  };
  for (const gate of gates) visit(gate.id);
  return ordered;
}

/**
 * Выбранная область gates замкнута по `dependsOn`: gate без своей
 * предпосылки упал бы только на integration. Предпосылка добавляется в
 * область явно — неявно ничего не подключается.
 */
function assertPrerequisites(repo: { gates: Gate[] }, selected: string[], label: string) {
  for (const id of selected)
    for (const parent of repo.gates.find((g) => g.id === id)?.dependsOn ?? [])
      if (!selected.includes(parent))
        throw new DomainError(
          `Область ${label}: gate ${id} требует ${parent} — добавьте ${parent} в область явно`,
        );
}

export function validateWorkflow(config: Config) {
  const repos = repositories(config);
  // Схема отказывает раньше; здесь — итог слияния и имя с репозиторием.
  const effortBindings = [
    ['reviewer', config.reviewer],
    ...Object.entries(config.roles).flatMap(([id, b]) => [
      [id, b],
      [`${id}.reviewer`, b.reviewer],
    ]),
    ...repos.flatMap((r) => [
      [`${r.id}.reviewer`, r.reviewer],
      ...Object.entries(r.roles ?? {}).flatMap(([id, b]) => [
        [`${r.id}.${id}`, b],
        [`${r.id}.${id}.reviewer`, b.reviewer],
      ]),
    ]),
  ] as [string, { runtime: string; effort?: string } | undefined][];
  for (const [name, binding] of effortBindings) {
    const message = unsupportedEffort(name, binding);
    if (message) throw new DomainError(message);
  }
  if (
    config.workspaceMode === 'embedded' &&
    (!config.workspaceRoot ||
      repos.length !== 1 ||
      repos[0].path !== config.workspaceRoot ||
      config.repository !== config.workspaceRoot ||
      config.storage !== 'central')
  )
    throw new DomainError(
      'Embedded workspace: один репозиторий в корне workspace и одна central SQLite',
    );
  const bindings = [
    ...repos.flatMap((r) => [
      ...Object.values(r.roles ?? {})
        .filter(Boolean)
        .flatMap((role) => [role, ...(role?.reviewer ? [role.reviewer] : [])]),
      ...(r.reviewer ? [r.reviewer] : []),
    ]),
    ...Object.values(config.roles),
    config.reviewer,
    ...Object.values(config.roles).flatMap((r) => (r.reviewer ? [r.reviewer] : [])),
  ];
  for (const binding of bindings) {
    if (!binding.toolProfile) continue;
    const profile = config.toolProfiles[binding.toolProfile];
    if (!profile || profile.runtime !== binding.runtime)
      throw new DomainError('Неизвестный или несовместимый toolProfile: ' + binding.toolProfile);
  }
  if (config.completionMode === 'remote') {
    if (repos.some((r) => !r.forge || !config.forgeConnections[r.forge.connection]))
      throw new DomainError(
        'Для remote completion задайте forge и connection у каждого компонента',
      );
  }
  for (const repo of repos) {
    // Условные gates (`when.paths`): то же правило, что у политики harness, —
    // но при загрузке конфигурации, с именем компонента, а не при сборке движка.
    // `when.always` (harness alpha.71) — не условие: gate исполняется всегда.
    if (repo.gates.some((g) => whenPaths(g))) {
      if (!repo.gates.some((g) => g.kind === 'test' && !whenPaths(g)))
        throw new DomainError(
          `Компонент ${repo.id}: нужен хотя бы один test gate без when — иначе задача может не исполнить ни одного теста`,
        );
      const generative = repo.gates.find((g) => whenPaths(g) && g.property);
      if (generative)
        throw new DomainError(
          `Компонент ${repo.id}: генеративный gate ${generative.id} не может быть условным (when)`,
        );
    }
    if (config.mode !== 'demo')
      for (const role of declaredRoles(config, repo.id)) {
        const writer = roleBinding(config, role, repo.id),
          reviewer = reviewerBinding(config, role, repo.id);
        if (writer.runtime === 'demo' || reviewer.runtime === 'demo')
          throw new DomainError('Demo adapter разрешён только в demo mode');
        // Тот же runtime у ревьюера — только явным разрешением правила вендора.
        if (
          writer.runtime === reviewer.runtime &&
          codeReviewVendor(config, role, repo.id) !== 'same-vendor-allowed'
        )
          throw new DomainError(
            'Для каждого исполнителя выберите другой runtime ревьюера или явно разрешите review.code.vendor: same-vendor-allowed',
          );
      }
    for (const steps of [
      repo.prepare,
      repo.dependencyBuild,
      repo.preflight,
      repo.lifecycle?.setup,
      repo.lifecycle?.ready,
      repo.lifecycle?.teardown,
    ])
      if (steps && new Set(steps.map((s) => s.id)).size !== steps.length)
        throw new DomainError('Step ids должны быть уникальны');
    validateGenerators(config, repo);
  }
  const seen = new Set<string>(),
    active = new Set<string>();
  const visit = (id: string) => {
    if (active.has(id)) throw new DomainError('Цикл зависимостей компонентов: ' + id);
    if (seen.has(id)) return;
    const repo = repository(config, id);
    active.add(id);
    for (const dep of repo.dependsOn ?? []) visit(dep);
    active.delete(id);
    seen.add(id);
  };
  repos.forEach((r) => visit(r.id));
  if (new Set(config.contextPacks.map((p) => p.id)).size !== config.contextPacks.length)
    throw new DomainError('Context pack ids должны быть уникальны');
  for (const p of config.contextPacks) {
    repository(config, p.repositoryId);
    if (new Set(p.files).size !== p.files.length)
      throw new DomainError('Повтор файлов context pack');
    if (Boolean(p.revision) !== Boolean(p.digest))
      throw new DomainError('Закрепите revision и digest вместе');
  }
  if (new Set(config.resources.map((r) => r.id)).size !== config.resources.length)
    throw new DomainError('Resource ids должны быть уникальны');
  for (const r of config.resources)
    if (
      r.kind === 'port' &&
      (!/^\d+$/.test(r.value) || Number(r.value) < 1024 || Number(r.value) > 65535)
    )
      throw new DomainError('Ресурс port должен содержать порт 1024–65535');
  for (const gates of [...repos.map((r) => r.gates), config.workspaceGates]) {
    orderedGates(gates);
    if (gates.some((g) => g.id === 'requirement-source'))
      throw new DomainError('requirement-source — зарезервированный gate');
    for (const gate of gates) validateResources(config, gate.resources ?? []);
  }
}
/**
 * Генераторы компонента: правила harness (`generatorIssues` — ID, выходы
 * между собой, со входами и инструментом, защищёнными путями и служебными
 * каталогами) и пути, которые знает только хост: файл компонента, локальные
 * данные контура и закреплённые файлы context packs. Выход генератора
 * controller записывает в обход области записи — поэтому выход не может
 * перекрыть то, что исполнитель менять не вправе.
 */
function validateGenerators(config: Config, repo: ReturnType<typeof repositories>[number]) {
  const generators = repo.generators ?? [];
  if (!generators.length) return;
  const refuse = (message: string) => {
    throw new DomainError(`Компонент ${repo.id}: ${message}`);
  };
  const [issue] = generatorIssues({ generators, protectedPaths: repo.protectedPaths });
  if (issue) refuse(issue.message);
  const reserved: [string, string][] = [
    ['.devcontour-local', 'локальные данные контура'],
    ...(repo.configFile ? [[repo.configFile, 'файл компонента'] as [string, string]] : []),
    ...config.contextPacks
      .filter((p) => p.repositoryId === repo.id)
      .flatMap((p) => [...p.files, ...p.references])
      .map((f): [string, string] => [f, 'файл context pack']),
  ];
  for (const g of generators)
    for (const out of g.outputs)
      for (const [path, what] of reserved)
        if (pathsOverlap(out, path))
          refuse(`Выход генератора ${g.id} (${out}) пересекает ${what} ${path}`);
}
/**
 * Действующая область записи задачи — пересечение области роли и задачи;
 * `undefined` — весь репозиторий (нет ни той, ни другой).
 */
export function effectiveWriteArea(
  config: Config,
  task: Pick<TaskInput, 'role' | 'repositoryId' | 'writePaths'>,
): string[] | undefined {
  const roleScope = roleBinding(config, task.role, task.repositoryId)?.writePaths;
  const own = task.writePaths?.length ? task.writePaths : undefined;
  if (!roleScope?.length) return own;
  if (!own) return roleScope;
  return [
    ...new Set(
      own.flatMap((path) =>
        insideFolded(path, roleScope) ? [path] : roleScope.filter((p) => insideFolded(p, [path])),
      ),
    ),
  ];
}
/**
 * Генераторы, чьи входы или инструмент задача вправе изменить: их выходы
 * controller перестроит в коммите задачи, в том числе в чужой области.
 */
export function derivedWrites(
  config: Config,
  task: Pick<TaskInput, 'role' | 'repositoryId' | 'writePaths'>,
): GeneratorPolicy[] {
  const generators = repository(config, task.repositoryId).generators ?? [];
  if (!generators.length) return [];
  const area = effectiveWriteArea(config, task);
  return generators.filter((g) =>
    [...g.inputs, ...g.tool].some((p) => !area || area.some((a) => pathsOverlap(a, p))),
  );
}
export function validateResources(config: Config, ids: string[]) {
  for (const id of ids)
    if (!config.resources.some((r) => r.id === id))
      throw new DomainError('Неизвестный ресурс: ' + id);
}
export function validateTaskContext(
  config: Config,
  task: TaskInput,
  /**
   * `history` — чтение уже записанной задачи (импорт Git sync): правило
   * условных gates относится к постановке и выдаче, а не к истории. Задача,
   * принятая до того, как её gate стал условным, иначе блокировала бы
   * синхронизацию навсегда — изменить принятую задачу нельзя.
   */
  options: { history?: boolean } = {},
) {
  validateResources(config, task.resources ?? []);
  // Роль объявляет workspace, и задача может ссылаться только на объявленную:
  // у неизвестной роли нет ни области записи, ни runtime, ни ревьюера, и
  // исполнителя для неё просто не существует.
  if (!declaredRoles(config, task.repositoryId).includes(task.role))
    throw new DomainError(
      `Роль ${task.role} не объявлена; доступны: ${declaredRoles(config, task.repositoryId).join(', ')}`,
    );
  const keys = new Set<string>();
  for (const link of task.requirements ?? []) {
    const key = `${link.source}#${link.id}`;
    if (keys.has(key)) throw new DomainError('Повтор требования: ' + key);
    keys.add(key);
    if (createHash('sha256').update(link.text).digest('hex') !== link.digest)
      throw new DomainError('Текст требования не соответствует digest');
    if (
      !repository(config, task.repositoryId).gates.some(
        (g) => g.id === link.gate && g.kind === 'test',
      )
    )
      throw new DomainError('Требование должно ссылаться на test gate: ' + link.gate);
  }
  // Область записи — пересечение роли и задачи. Когда они не пересекаются,
  // исполнитель не вправе изменить ни одного файла: прогон отработает, потратит
  // попытку и упрётся в «изменены файлы вне области задачи/роли» — а причина в
  // постановке, и видна она была ещё до выдачи.
  const roleScope = roleBinding(config, task.role, task.repositoryId)?.writePaths;
  if (task.writePaths?.length && roleScope?.length) {
    const reachable = task.writePaths.filter(
      (path) => withinPaths(path, roleScope) || roleScope.some((p) => withinPaths(p, [path])),
    );
    if (!reachable.length)
      throw new DomainError(
        `Область записи задачи (${task.writePaths.join(', ')}) не пересекается с областью роли ` +
          `${task.role} (${roleScope.join(', ')}): исполнитель не сможет изменить ни одного файла`,
      );
  }
  // Правка инструмента генератора меняет его выходы. Когда выходы лежат вне
  // области роли, это запись в чужую область, которую ревью кода роли не
  // охватывает: инструмент правит роль-владелец выходов. Правка входов
  // (данных) допустима — выход перестроит controller. История не
  // перепроверяется: генератор мог появиться после принятия задачи.
  if (!options.history && roleScope?.length) {
    const area = effectiveWriteArea(config, task);
    for (const g of repository(config, task.repositoryId).generators ?? []) {
      const tools = g.tool.filter((t) => !area || area.some((a) => pathsOverlap(a, t)));
      const foreign = g.outputs.filter((out) => !insideFolded(out, roleScope));
      if (tools.length && foreign.length)
        throw new DomainError(
          `Задача может изменить инструмент генератора ${g.id} (${tools.join(', ')}), а его выходы ` +
            `(${foreign.join(', ')}) лежат вне области записи роли ${task.role} (${roleScope.join(', ')}): ` +
            'так задача перепишет чужую область. Поручите правку инструмента роли, которой принадлежат выходы, ' +
            'или сузьте область записи задачи до входов генератора',
        );
    }
  }
  if (task.gates) {
    const repo = repository(config, task.repositoryId);
    const own = repo.gates;
    // Группы раскрываются в явный список; состав и циклы проверяет раскрытие.
    const gates = expandGates(repo, task.gates);
    assertPrerequisites(repo, gates, 'задачи');
    // Проверками без теста задача доказать себя не может: typecheck и lint
    // проходят и на нереализованном коде.
    if (!gates.some((id) => own.some((g) => g.id === id && g.kind === 'test')))
      throw new DomainError('Область доказательства задачи должна включать test gate');
    // Условный test gate, не задетый diff, не исполняется: задача с одними
    // условными тестами могла бы пройти, не запустив ни одного. Исполняется
    // всегда test gate без when или gate, названный требованием задачи.
    const linked = new Set((task.requirements ?? []).map((l) => l.gate));
    if (
      !options.history &&
      !gates.some((id) =>
        own.some((g) => g.id === id && g.kind === 'test' && (!whenPaths(g) || linked.has(id))),
      )
    )
      throw new DomainError(
        'Область доказательства задачи должна включать test gate без when (или названный её требованием): условный gate может не исполниться',
      );
    for (const link of task.requirements ?? [])
      if (!gates.includes(link.gate))
        throw new DomainError('Требование ссылается на проверку вне области задачи: ' + link.gate);
  }
  const consumerIds = (task.consumers ?? []).map((c) => c.repositoryId);
  if (new Set(consumerIds).size !== consumerIds.length)
    throw new DomainError(
      'Потребитель назван дважды: объедините его проверки в одну запись (группа или список gates)',
    );
  for (const consumer of task.consumers ?? []) {
    if (consumer.repositoryId === task.repositoryId)
      throw new DomainError('Потребитель — другой компонент, а не компонент задачи');
    const repo = repository(config, consumer.repositoryId);
    if (!dependsOnRepository(config, consumer.repositoryId, task.repositoryId))
      throw new DomainError(
        `Компонент ${consumer.repositoryId} не зависит от ${task.repositoryId}: он не потребитель`,
      );
    const gates = expandGates(repo, consumer.gates);
    assertPrerequisites(repo, gates, `потребителя ${repo.id}`);
    if (!gates.some((id) => repo.gates.some((g) => g.id === id && g.kind === 'test')))
      throw new DomainError(`Проверки потребителя ${repo.id} должны включать test gate`);
  }
  if (task.scope === 'workspace' && new Set(task.relatedRepositories ?? []).size < 2)
    throw new DomainError('Общая задача должна затрагивать минимум два компонента');
  for (const id of task.relatedRepositories ?? []) repository(config, id);
  for (const id of task.contextPacks ?? [])
    if (!config.contextPacks.some((p) => p.id === id))
      throw new DomainError('Неизвестный context pack: ' + id);
}
/**
 * Пути области записи задачи, которые роль не может изменить ни в какой
 * части: путь не лежит в области роли и не содержит её часть. Действующая
 * область — пересечение, поэтому такой путь исполнитель тронуть не вправе:
 * правка в нём — отказ «файлы вне области поручения/роли» и потраченная
 * попытка. Роль без области — весь репозиторий, лишних путей нет.
 */
export function outsideRoleScope(
  config: Config,
  task: Pick<TaskInput, 'role' | 'repositoryId' | 'writePaths'>,
): string[] {
  const roleScope = roleBinding(config, task.role, task.repositoryId)?.writePaths;
  if (!task.writePaths?.length || !roleScope?.length) return [];
  return task.writePaths.filter(
    (path) => !withinPaths(path, roleScope) && !roleScope.some((p) => withinPaths(p, [path])),
  );
}

/**
 * Причина отказа для путей вне области роли: какие роли того же компонента
 * вправе их изменить и что делать — отдельная задача такой роли, от которой
 * эта зависит, а не расширение области этой задачи.
 */
export function roleScopeAdvice(
  config: Config,
  task: Pick<TaskInput, 'role' | 'repositoryId'>,
  paths: string[],
): string {
  const roleScope = roleBinding(config, task.role, task.repositoryId)?.writePaths ?? [];
  const owners = declaredRoles(config, task.repositoryId).filter((role) => {
    if (role === task.role) return false;
    const scope = roleBinding(config, role, task.repositoryId)?.writePaths;
    // Роль без области пишет весь репозиторий, но такой совет ничего не
    // сужает: называются только роли, чья область явно покрывает пути.
    return !!scope?.length && paths.every((p) => withinPaths(p, scope));
  });
  return (
    `пути ${paths.join(', ')} вне области записи роли ${task.role} (${roleScope.join(', ')}): ` +
    'исполнитель этой роли не вправе их изменить, и попытка закончится отказом по области записи. ' +
    `Уберите их из задачи и создайте отдельную задачу ${owners.length ? 'роли ' + owners.join(' или ') : 'роли, которой принадлежат эти пути'}, ` +
    'от которой эта задача зависит (dependsOn)'
  );
}

/**
 * `withinPaths` без учёта регистра — как `pathsOverlap` harness: правила
 * генераторов сравнивают пути одинаково, иначе выход `Apps/Mobile/…` при
 * области роли `apps/mobile/` считался бы чужим (файловая система macOS
 * регистр не различает).
 */
const insideFolded = (path: string, prefixes: string[]) =>
  withinPaths(
    path.toLowerCase(),
    prefixes.map((p) => p.toLowerCase()),
  );
export const withinPaths = (path: string, prefixes: string[]) =>
  prefixes.some(
    (prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'),
  );

/**
 * Роли компонента, чья явная область записи покрывает путь, — самые узкие
 * первыми (длина совпавшего префикса). Роль без области (весь репозиторий)
 * владельцем не названа: такой совет ничего не сужает.
 */
export function pathOwners(config: Config, repositoryId: string, path: string): string[] {
  const depth = (role: string) =>
    Math.max(
      -1,
      ...(roleBinding(config, role, repositoryId)?.writePaths ?? [])
        .filter((p) => withinPaths(path, [p]))
        .map((p) => p.length),
    );
  return declaredRoles(config, repositoryId)
    .filter((role) => depth(role) >= 0)
    .sort((a, b) => depth(b) - depth(a));
}

/**
 * Роль черновика находки (F73): находку чинит роль, которой принадлежит её
 * путь, а не роль задачи, в которой её нашли. Исполнитель роли источника,
 * чья область записи путь не покрывает, не вправе изменить файл находки:
 * утверждённый как есть черновик тратил бы попытку на отказ по области.
 * Роль источника остаётся, когда её область покрывает путь (или она пишет
 * весь репозиторий); иначе — самая узкая роль, покрывающая путь. Если такой
 * роли нет или узких несколько, остаётся роль источника, а `note` говорит
 * ведущему, что роль нужно выбрать при разборе.
 */
export function findingRole(
  config: Config,
  repositoryId: string,
  path: string,
  sourceRole: string,
): { role: string; owners: string[]; note?: string } {
  const own = roleBinding(config, sourceRole, repositoryId)?.writePaths;
  const owners = pathOwners(config, repositoryId, path);
  if (!own?.length || withinPaths(path, own)) return { role: sourceRole, owners };
  const depth = (role: string) =>
    Math.max(
      ...(roleBinding(config, role, repositoryId)?.writePaths ?? [])
        .filter((p) => withinPaths(path, [p]))
        .map((p) => p.length),
    );
  const narrowest = owners.filter((r) => depth(r) === depth(owners[0]));
  if (narrowest.length === 1)
    return {
      role: narrowest[0],
      owners,
      note: `Роль ${narrowest[0]} выбрана по области записи пути ${path}; задача-источник — роли ${sourceRole}.`,
    };
  return {
    role: sourceRole,
    owners,
    note: narrowest.length
      ? `Путь ${path} вне области записи роли ${sourceRole}, а покрывают его несколько ролей (${narrowest.join(', ')}): выберите роль при разборе.`
      : `Путь ${path} вне области записи роли ${sourceRole}, и ни одна роль с явной областью его не покрывает: выберите роль при разборе.`,
  };
}

/**
 * Черновик находки, чья роль не может изменить файл находки (F73): путь
 * находки вне действующей области записи задачи. `owners` — роли, чья
 * область путь покрывает. `undefined` — не находка или путь в области.
 */
export function findingOutsideScope(
  config: Config,
  task: Pick<TaskInput, 'role' | 'repositoryId' | 'writePaths' | 'finding'>,
): { path: string; owners: string[] } | undefined {
  const path = task.finding?.path;
  if (!path) return undefined;
  const area = effectiveWriteArea(config, task);
  if (!area || withinPaths(path, area)) return undefined;
  return {
    path,
    owners: pathOwners(config, task.repositoryId, path).filter((r) => r !== task.role),
  };
}
