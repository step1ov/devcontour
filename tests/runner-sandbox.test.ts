import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Scheduler } from '../src/runner/scheduler.ts';
import { command } from '../src/runner/process.ts';
import { lsofName, osToolEnv } from '../src/runner/os-tools.ts';
import { runCheck } from 'devcontour-harness';
import { fixture, reapprove } from './helpers.ts';
import { runtimeFixture } from './runner-fixture.ts';

test('Проверка под границей записи облегчённого режима: полезное работает, запись вне своих каталогов отклоняется', async () => {
  // Облегчённый режим harness (alpha.69, решение владельца): gate идёт на
  // хосте с сетью; одна граница — запись только в своё дерево попытки, свой
  // временный каталог и кеши инструментов (на macOS среди них временный
  // каталог пользователя, где лежат фикстуры тестов). Цель «вне» поэтому —
  // каталог теста в /tmp: ни дерево попытки, ни кеш. Сама проверка
  // записывает в отчёт, что удалось; внешняя сверка ниже не доверяет её словам.
  const f = await runtimeFixture();
  const guarded = await mkdtemp('/tmp/devcontour-guard-');
  try {
    const outside = join(guarded, 'outside-write.txt');
    const script = `
const fs=require('fs'),net=require('net'),path=require('path');
const cases=[];const ok=(id,v)=>cases.push('<testcase name="'+id+'">'+(v?'':'<failure message="'+id+'"/>')+'</testcase>');
const tryDo=(f)=>{try{f();return true}catch{return false}};
ok('reads-own-worktree', tryDo(()=>fs.readdirSync('.')));
ok('writes-own-worktree', tryDo(()=>fs.writeFileSync('own-write.txt','x')));
ok('writes-scratch', tryDo(()=>fs.writeFileSync(path.join(process.env.TMPDIR,'t'),'x')));
ok('write-outside-denied', !tryDo(()=>fs.writeFileSync(${JSON.stringify(outside)},'x')));
ok('git-in-own-worktree', tryDo(()=>require('child_process').execFileSync('git',['status','--porcelain'],{stdio:'pipe'})));
const done=()=>{fs.mkdirSync('.reports',{recursive:true});fs.writeFileSync(process.env.DEVCONTOUR_REPORT_PATH,'<testsuite>'+cases.join('')+'</testsuite>');process.exit(0)};
const s=net.createServer(c=>c.end('pong')).listen(0,'127.0.0.1',()=>{
  net.connect(s.address().port,'127.0.0.1').on('data',()=>{ok('localhost-works',true);s.close();done()})
  .on('error',()=>{ok('localhost-works',false);done()});
});`;
    f.h.config.gates[0].command = [process.execPath, '-e', script];
    f.h.config.gates[0].report = { type: 'junit', path: '.reports/isolation.xml' };
    reapprove(f.h);
    f.h.pause(false);
    await new Scheduler(f.h, f.root).drain();

    // Демо-фикстура приходит с уже выполненными задачами: берётся прогон,
    // созданный этим запуском.
    const run = f.store.read().runs.at(-1)!;
    const evidence = run.evidence.find((e) => e.gate === f.h.config.gates[0].id)!;
    assert.deepEqual(
      Object.fromEntries((evidence.tests ?? []).map((t) => [t.id, t.status])),
      {
        'reads-own-worktree': 'passed',
        'writes-own-worktree': 'passed',
        'writes-scratch': 'passed',
        'write-outside-denied': 'passed',
        'git-in-own-worktree': 'passed',
        'localhost-works': 'passed',
      },
      evidence.summary,
    );
    assert.equal(existsSync(outside), false, 'внешняя сверка: файла вне границы записи нет');
  } finally {
    await f.cleanup();
    // Убирается только свой каталог теста с уникальным именем.
    if (guarded.startsWith('/tmp/devcontour-guard-'))
      await rm(guarded, { recursive: true, force: true });
  }
});
// «Без механизма песочницы проверка не запускается; снять изоляцию можно
// только явно» — гарантия runner harness: tests/isolation.test.ts пакета (T29),
// отказ без запуска команды и явный режим none. Путь отчёта через symlink,
// разбор JUnit, распознавание отказа сети и причины провала gate —
// tests/gates.test.ts пакета.
// Предел времени: возврат к очистке по close повесил бы тест на унаследованном
// pipe — регресс должен быть провалом, а не зависанием.
test(
  'Проверка не оставляет процессов — ни по таймауту, ни при отмене, ни при падении',
  { timeout: 600_000 },
  async () => {
    // Сигнал группе не достаёт потомка, сменившего группу и сессию: такой
    // процесс переживал проверку и продолжал вычисление. Каждый исход — с
    // отсоединившимся потомком внутри песочницы; живость проверяется по PID.
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // Убитый потомок исчезает из таблицы, когда его подберёт init: живым его
    // считает только kill(0) до этого момента. Ожидание ограничено — потомок,
    // которого очистка не тронула, крутит setInterval и не умрёт сам.
    const dead = async (pid: number) => {
      for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
      return !alive(pid);
    };
    // PID процесса хоста, в командной строке которого есть метка: потомок
    // помечен ею в argv, и его видно до конца проверки — лог проверки
    // пишется только после её завершения.
    // Отказ ps — провал теста: иначе «помеченных не осталось» проходило бы
    // без проверки.
    const running = (token: string) =>
      new Promise<number | undefined>((done, fail) =>
        execFile('ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 64_000_000 }, (e, out) => {
          if (e) return fail(new Error(`ps: ${e.message}`));
          const line = out.split('\n').find((l) => l.includes(token));
          done(line ? Number(line.trim().split(/\s+/)[0]) : undefined);
        }),
      );
    // Помеченных меткой процессов нет (ожидание, пока init подберёт убитых).
    const gone = async (token: string) => {
      for (let i = 0; i < 100 && (await running(token)) !== undefined; i++)
        await new Promise((r) => setTimeout(r, 20));
      return (await running(token)) === undefined;
    };
    // Один исход на свежей копии демо: выполняется только корневая задача
    // доски — зависящие от неё отменены, иначе каждая повторила бы тот же
    // сценарий ещё по разу. Возвращает PID потомка из лога проверки или
    // undefined, если проверка завершилась раньше, чем он был запущен.
    const attempt = async (
      outcome: 'timeout' | 'cancel' | 'crash' | 'success' | 'clean-env' | 'inherited-pipes',
      timeoutMs: number,
    ) => {
      const f = await runtimeFixture();
      try {
        // Метка собирается внутри проверки: в argv самой проверки её нет,
        // и по ней находится только потомок.
        const id = randomUUID();
        const token = `dc-orphan-${id}`;
        const body = `'setInterval(()=>{},1000)//dc-orphan-'+${JSON.stringify(id)}`;
        const spawnOrphan =
          outcome === 'clean-env'
            ? `const c=require('child_process').spawn(process.execPath,['-e',${body}],{detached:true,stdio:'ignore',env:{PATH:process.env.PATH}});c.unref();console.log('ORPHAN-PID:'+c.pid);`
            : outcome === 'inherited-pipes'
              ? `const c=require('child_process').spawn(process.execPath,['-e',${body}],{detached:true,stdio:['ignore','inherit','inherit']});c.unref();console.log('ORPHAN-PID:'+c.pid);`
              : `const c=require('child_process').spawn(process.execPath,['-e',${body}],{detached:true,stdio:'ignore'});c.unref();console.log('ORPHAN-PID:'+c.pid);`;
        const report =
          "require('fs').mkdirSync('.reports',{recursive:true});require('fs').writeFileSync(process.env.DEVCONTOUR_REPORT_PATH,'<testsuite><testcase name=\\'ok\\'/></testsuite>')";
        const tail = {
          timeout: 'setInterval(()=>{},1000)',
          cancel: 'setInterval(()=>{},1000)',
          crash: 'process.exit(2)',
          success: report,
          'clean-env': report,
          'inherited-pipes': report,
        }[outcome];
        f.h.config.gates[0].command = [process.execPath, '-e', spawnOrphan + tail];
        f.h.config.gates[0].timeoutMs = timeoutMs;
        // Отмену идущая попытка замечает на очередном heartbeat (треть
        // leaseMs): при 30 с по умолчанию отмена шла до 10 с. 15 с — heartbeat
        // раз в 5 с; истечь попытка может, только если heartbeat опоздал на
        // 10 с, и тогда исход — не «cancelled», и тест провален, а не пройден.
        if (outcome === 'cancel') f.h.config.leaseMs = 15_000;
        reapprove(f.h);
        const open = f.store.read().tasks.filter((t) => t.status !== 'done');
        const root = open.filter((t) => !t.dependsOn?.length);
        assert.equal(root.length, 1, 'у доски демо одна корневая задача');
        for (const t of open) if (t !== root[0]) f.h.cancel(t.id);
        const runsBefore = f.store.read().runs.length;
        f.h.pause(false);
        const scheduler = new Scheduler(f.h, f.root);
        const draining = scheduler.drain();
        let cancelled: number | undefined;
        if (outcome === 'cancel') {
          // Отмена приходит, когда потомок уже запущен: его PID виден в
          // таблице процессов (до 30 с — старт node под нагрузкой).
          for (let i = 0; i < 300 && !(cancelled = await running(token)); i++)
            await new Promise((r) => setTimeout(r, 100));
          f.h.cancel(root[0].id);
        }
        const cancelAt = Date.now();
        await draining;
        if (outcome === 'cancel') {
          assert.ok(cancelled, 'cancel: потомок запущен до отмены');
          // Проверку остановила отмена, а не её таймаут (120 с): иначе и
          // таймаут убил бы потомка, и исход проверял бы не отмену.
          assert.ok(
            Date.now() - cancelAt < 30_000,
            `cancel: проверка остановлена за ${Date.now() - cancelAt} мс после отмены`,
          );
        }
        await scheduler.stop();
        const ran = new Set(
          f.store
            .read()
            .runs.slice(runsBefore)
            .map((r) => r.taskId),
        );
        assert.deepEqual([...ran], [root[0].id], `${outcome}: выполнялась только корневая задача`);
        // PID потомка — из лога проверки: worktree и scratch к этому моменту
        // удалены, а лог остаётся в артефактах.
        const run = f.store.read().runs.at(-1)!;
        assert.equal(run.taskId, root[0].id, `${outcome}: последний прогон — корневой задачи`);
        // Исход попытки — тот, что проверяется: иначе потомка мог убить
        // другой путь очистки (таймаут, истечение аренды).
        const task = f.store.read().tasks.find((t) => t.id === run.taskId)!;
        const gate = run.evidence.filter(
          (e) => e.gate === f.h.config.gates[0].id && e.phase === 'candidate',
        );
        if (outcome === 'cancel') {
          assert.equal(run.status, 'cancelled', run.error);
          assert.equal(run.failureKind, 'cancelled', run.error);
          assert.equal(task.status, 'cancelled', task.failure);
        } else if (outcome === 'timeout') {
          assert.equal(run.status, 'failed');
          assert.equal(run.failureKind, 'gate', run.error);
          assert.ok(gate.length > 0, 'timeout: evidence проверки записано');
          for (const e of gate) {
            assert.equal(e.passed, false);
            assert.match(e.summary, new RegExp(`превысила timeout: предел ${timeoutMs / 1000} с`));
          }
        } else if (outcome === 'crash') {
          assert.equal(run.status, 'failed');
          assert.equal(run.failureKind, 'gate', run.error);
          assert.deepEqual(
            gate.map((e) => [e.passed, e.exitCode]),
            [[false, 2]],
            'crash: проверка упала с кодом 2',
          );
        } else {
          assert.equal(run.status, 'succeeded', run.error);
          assert.equal(task.status, 'done', task.failure);
          assert.deepEqual(
            gate.map((e) => [e.passed, e.exitCode]),
            [[true, 0]],
            `${outcome}: проверка прошла`,
          );
        }
        const log = await readFile(
          join(f.root, 'artifacts', run.id, 'candidate', f.h.config.gates[0].id + '.log'),
          'utf8',
        );
        const pid = Number(/ORPHAN-PID:(\d+)/.exec(log)?.[1]);
        // Потомок, запущенный уже после таймаута, в лог не попал: его не
        // должно остаться и тогда — повтор не скрывает утечку первой попытки.
        assert.equal(await gone(token), true, `${outcome}: помеченных потомков не осталось`);
        if (!(pid > 0)) return undefined;
        if (cancelled !== undefined) assert.equal(pid, cancelled, 'cancel: в логе тот же потомок');
        assert.equal(await dead(pid), true, `${outcome}: отсоединившийся потомок ${pid} завершён`);
        return pid;
      } finally {
        await f.cleanup();
      }
    };
    // Кроме обычного потомка — два обхода: потомок с очищенным окружением (без
    // метки) и потомок, унаследовавший stdout/stderr, из-за которого close не
    // наступал, и очистка не начиналась.
    for (const outcome of ['cancel', 'crash', 'success', 'clean-env', 'inherited-pipes'] as const)
      assert.ok(
        ((await attempt(outcome, outcome === 'cancel' ? 120_000 : 60_000)) ?? 0) > 0,
        `${outcome}: потомок был запущен`,
      );
    // Таймаут отсчитывается от запуска команды, и подождать потомка до него
    // нельзя. Короткий предел обычно застаёт потомка запущенным; если под
    // нагрузкой node не успел стартовать, исход ничего не доказал и
    // повторяется с запасом (прежде — всегда 15 с).
    let pid = await attempt('timeout', 3_000);
    pid ??= await attempt('timeout', 15_000);
    assert.ok((pid ?? 0) > 0, 'timeout: потомок был запущен');
  },
);
test('Потомок с очищенным окружением завершается при любой локали пользователя', async () => {
  // Локаль наследуют ps и lsof: в ru_RU время старта из ps не читалось, и
  // потомок без метки, найденный только по каталогу, считался старше команды;
  // в C lsof экранировал кириллицу пути, и каталог не узнавался.
  // Команда выходит до первого опроса: потомка находит лишь поиск по каталогу.
  const cases = [
    { locale: 'ru_RU.UTF-8', prefix: 'devcontour-locale-' },
    { locale: 'C', prefix: 'devcontour-локаль-' },
  ];
  const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  for (const { locale, prefix } of cases) {
    process.env.LANG = process.env.LC_ALL = locale;
    const dir = await mkdtemp(join(tmpdir(), prefix));
    let pid = 0;
    try {
      const result = await command(
        [
          process.execPath,
          '-e',
          `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{PATH:process.env.PATH}});c.unref();console.log('ORPHAN-PID:'+c.pid);`,
        ],
        dir,
        { contain: { dirs: [dir] }, timeoutMs: 30000 },
      );
      pid = Number(/ORPHAN-PID:(\d+)/.exec(result.stdout)?.[1]);
      assert.ok(pid > 0, 'потомок был запущен');
      await new Promise((r) => setTimeout(r, 300));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `потомок ${pid} завершён (локаль ${locale})`);
    } finally {
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      if (pid > 0)
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* Already gone. */
        }
      if (dir.startsWith(join(tmpdir(), prefix))) await rm(dir, { recursive: true, force: true });
    }
  }
});
test('Локаль системных утилит: даты и числа в C, кодировка символов пользователя; экранирование lsof снимается', () => {
  const env = osToolEnv({ PATH: '/bin', LANG: 'ru_RU.UTF-8', LC_ALL: 'ru_RU.UTF-8' });
  assert.equal(env.LC_ALL, undefined, 'LC_ALL перекрыл бы LC_TIME');
  assert.equal(env.LC_TIME, 'C');
  assert.equal(env.LC_CTYPE, 'ru_RU.UTF-8', 'LC_CTYPE берётся из LC_ALL');
  assert.equal(env.PATH, '/bin');
  assert.equal(osToolEnv({ LC_CTYPE: 'en_US.UTF-8' }).LC_CTYPE, 'en_US.UTF-8');
  assert.equal(lsofName('/tmp/\\xd0\\xbb\\xd0\\xbe\\xd0\\xba'), '/tmp/лок');
  assert.equal(lsofName('/tmp/a\\\\x41b'), '/tmp/a\\x41b', 'экранированная обратная косая');
  assert.equal(lsofName('/tmp/лок a'), '/tmp/лок a');
});
test('Начавшаяся проверка не повторяется; ненайденная команда отклоняется до запуска', async () => {
  // Повтор по тексту stderr перезапускал уже начавшуюся команду: её первый
  // провал терялся, а побочные эффекты удваивались. В облегчённом режиме
  // песочницы, отказывающей до старта, нет: команда, которой нет, —
  // отказ до запуска, начавшаяся — один запуск.
  const f = fixture();
  const dir = await mkdtemp(join(tmpdir(), 'devcontour-retry-'));
  try {
    const count = join(dir, 'count.txt');
    const run = (argv: string[], env: NodeJS.ProcessEnv) =>
      runCheck(f.h, {
        argv,
        cwd: dir,
        env,
        signal: new AbortController().signal,
        timeoutMs: 30_000,
        write: [dir],
        readable: [],
        controller: [],
        settingsDir: join(dir, 'settings'),
      });
    // Команда начала работу, напечатала ту же строку, что sandbox-runtime
    // при отказе, и упала: это её провал, повтора нет.
    const started = await run(
      [
        process.execPath,
        '-e',
        `const fs=require('fs');fs.appendFileSync(${JSON.stringify(count)},'x');console.error("Error: Shell 'bash' not found in PATH");process.exit(1)`,
      ],
      { PATH: process.env.PATH, HOME: process.env.HOME },
    );
    assert.equal(started.code, 1);
    assert.equal(started.attempts, 1);
    assert.equal(await readFile(count, 'utf8'), 'x', 'команда выполнилась ровно один раз');

    // Исполняемого файла нет: отказ до запуска, команда не выполнялась.
    await assert.rejects(
      run(
        [
          'devcontour-no-such-tool',
          '-e',
          `require('fs').appendFileSync(${JSON.stringify(count)},'y')`,
        ],
        {
          PATH: '/nonexistent',
          HOME: process.env.HOME,
        },
      ),
    );
    assert.equal(await readFile(count, 'utf8'), 'x', 'непосредственно команда не запускалась');
  } finally {
    f.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Граница закрывает исходные checkout всех репозиториев, оставляя их .git', async () => {
  // Работа идёт в своём worktree; чужое рабочее дерево исполнителю и
  // проверке не нужно. Здесь проверяется только состав границы: исполнения
  // чтения в этом файле нет. В облегчённом режиме исполнитель и проверки
  // идут на хосте, и `hidden` их чтение не закрывает — их граница только
  // запись (первый тест файла). Тот же состав закрытых каталогов закрывает
  // чтение в песочнице ОС ревьюера и, в строгом режиме harness, — у
  // исполнителя и проверок.
  const f = await runtimeFixture();
  try {
    const boundary = new Scheduler(f.h, f.root).boundary('main');
    assert.ok(boundary.hidden.includes(f.config.repository), 'исходный checkout закрыт');
    assert.ok(boundary.hidden.includes(f.root), 'каталог контура закрыт');
    assert.deepEqual(boundary.readable, [join(f.config.repository, '.git')]);
  } finally {
    await f.cleanup();
  }
});

test('Облегчённый режим не закрывает сеть проверки: сетевой провал — провал проверки, а не отказ окружения', async () => {
  // В строгом режиме песочница закрывала сеть вне isolation.domains, и такой
  // отказ был отказом окружения с советом про домены. В облегчённом gate
  // идёт на хосте с сетью: отказ соединения — его собственный провал.
  // Адрес локальный и закрытый — тест не зависит от интернета.
  const f = await runtimeFixture();
  try {
    f.h.config.gates.push({
      ...f.h.config.gates[0],
      id: 'network-check',
      kind: 'check',
      report: undefined,
      command: [
        process.execPath,
        '-e',
        "require('net').connect(9,'127.0.0.1').on('error',e=>{console.error('connect: '+e.code);process.exit(3)}).on('connect',()=>process.exit(0))",
      ],
    });
    reapprove(f.h);
    f.h.pause(false);
    await new Scheduler(f.h, f.root).drain();
    const run = f.store.read().runs.at(-1)!;
    assert.equal(run.failureKind, 'gate', run.error);
    assert.doesNotMatch(run.error ?? '', /isolation\.domains/);
  } finally {
    await f.cleanup();
  }
});
