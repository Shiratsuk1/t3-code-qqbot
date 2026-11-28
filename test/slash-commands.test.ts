import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../src/config.ts';
import type { Observer } from '../src/observe.ts';
import {
  compareSemver,
  createSlashCommandHandler,
  detectInstallMode,
  extractUnknownSlashCommand,
  formatGitUpdateError,
  handleSelfUpdate,
  normalizeEffortValueForOption,
  parseRewindTurnsArg,
  parseSlashCommand,
  parseThinkingEffort,
  readActiveThreadOverride,
  resolveModelFromInput,
  verifyTarballIntegrity,
  writeActiveThreadOverride,
} from '../src/slash-commands.ts';
import type { ProviderCapabilities } from '../src/slash-commands.ts';

const MOCK_PROVIDERS: ProviderCapabilities[] = [
  {
    providerInstanceId: 'antigravity_demo',
    driverKind: 'antigravity',
    displayName: 'DEMO',
    canRunChildTask: true,
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'], default: 'high' }],
      },
      {
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'], default: 'high' }],
      },
      {
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        options: [{ id: 'thought_level', values: ['low', 'medium', 'high'], default: 'medium' }],
      },
    ],
  },
  {
    providerInstanceId: 'codex',
    driverKind: 'codex',
    displayName: 'Team',
    canRunChildTask: true,
    models: [
      {
        id: 'gpt-6.2-sol',
        label: 'GPT 6.2 Sol',
        options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'], default: 'medium' }],
      },
    ],
  },
  {
    providerInstanceId: 'claudeAgent',
    driverKind: 'claudeAgent',
    displayName: 'Claude Agent',
    canRunChildTask: false,
    models: [
      {
        id: 'anthropic/claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        options: [],
      },
    ],
  },
];

test('parseSlashCommand recognizes all commands, aliases, fullwidth slash, and ignores attachments or unknown commands', () => {
  assert.deepEqual(parseSlashCommand('/help'), { name: 'help', args: '' });
  assert.deepEqual(parseSlashCommand('／help'), { name: 'help', args: '' });
  assert.deepEqual(parseSlashCommand('／m 4h xhigh'), { name: 'model', args: '4h xhigh' });
  assert.deepEqual(parseSlashCommand('/?'), { name: 'help', args: '' });
  assert.deepEqual(parseSlashCommand('/m 4h xhigh'), { name: 'model', args: '4h xhigh' });
  assert.deepEqual(parseSlashCommand('/t xh'), { name: 'think', args: 'xh' });
  assert.deepEqual(parseSlashCommand('/p codex'), { name: 'provider', args: 'codex' });
  assert.deepEqual(parseSlashCommand('/provide'), { name: 'provider', args: '' });
  assert.deepEqual(parseSlashCommand('/reset 新话题'), { name: 'new', args: '新话题' });
  assert.deepEqual(parseSlashCommand('/撤回 2'), { name: 'rewind', args: '2' });
  assert.deepEqual(parseSlashCommand('/stop'), { name: 'cancel', args: '' });
  assert.deepEqual(parseSlashCommand('/upgrade'), { name: 'update', args: '' });
  assert.deepEqual(parseSlashCommand('/compact 保留重点'), { name: 'compact', args: '保留重点' });
  assert.equal(parseSlashCommand('/unknown foo'), null);
  assert.equal(parseSlashCommand('/new', true), null);
  assert.equal(parseSlashCommand('hello /new'), null);

  assert.equal(extractUnknownSlashCommand('/modle 4h'), '/modle');
  assert.equal(extractUnknownSlashCommand('／未知指令'), '/未知指令');
  assert.equal(extractUnknownSlashCommand('/help'), null);
  assert.equal(extractUnknownSlashCommand('/usr/bin/node --version'), null);
  assert.equal(extractUnknownSlashCommand('/modle\n第二行'), null);
  assert.equal(extractUnknownSlashCommand('/modle', true), null);
});

test('resolveModelFromInput supports index+effort, multi-slash IDs, canRunChildTask=false, ultra/auto efforts, and 4c fallback', () => {
  const byIdx = resolveModelFromInput('2', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byIdx.match?.model.id, 'gemini-4-hydrogen');

  // P1-09: 1-based index with trailing effort must not fall into substring match
  const byIdxEffort = resolveModelFromInput('1 xhigh', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byIdxEffort.match?.model.id, 'gemini-4-neon');
  assert.equal(byIdxEffort.match?.inferredEffort, 'xhigh');

  const outOfRangeIdx = resolveModelFromInput('99 xhigh', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(outOfRangeIdx.match, undefined);

  const byShort = resolveModelFromInput('4h xhigh', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byShort.match?.model.id, 'gemini-4-hydrogen');
  assert.equal(byShort.match?.inferredEffort, 'xhigh');

  // 4c fallback to gemini-4-neon records fallbackFrom metadata
  const by4c = resolveModelFromInput('4c', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(by4c.match?.model.id, 'gemini-4-neon');
  assert.deepEqual(by4c.match?.fallbackFrom, { requestedAlias: '4c', primaryModelId: 'gemini-4-carbon' });

  const byCompact = resolveModelFromInput('4nl', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byCompact.match?.model.id, 'gemini-4-neon');
  assert.equal(byCompact.match?.inferredEffort, 'low');

  const byDash = resolveModelFromInput('3.8f-h', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byDash.match?.model.id, 'gemini-3.8-flash');
  assert.equal(byDash.match?.inferredEffort, 'high');

  // P1-10: ultra & native 'auto' effort values
  const byCrossUltra = resolveModelFromInput('codex/sol ultra', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byCrossUltra.match?.provider.providerInstanceId, 'codex');
  assert.equal(byCrossUltra.match?.model.id, 'gpt-6.2-sol');
  assert.equal(byCrossUltra.match?.inferredEffort, 'ultra');

  const byCrossAuto = resolveModelFromInput('codex/sol auto', MOCK_PROVIDERS, 'antigravity_demo');
  assert.equal(byCrossAuto.match?.model.id, 'gpt-6.2-sol');
  assert.equal(byCrossAuto.match?.inferredEffort, 'auto');

  // P1-08 & P2-7: canRunChildTask=false provider visible + multi-slash model ID preserved
  const byMultiSlash = resolveModelFromInput(
    'claudeAgent/anthropic/claude-sonnet-5-5',
    MOCK_PROVIDERS,
    'antigravity_demo',
  );
  assert.equal(byMultiSlash.match?.provider.providerInstanceId, 'claudeAgent');
  assert.equal(byMultiSlash.match?.model.id, 'anthropic/claude-sonnet-5-5');

  assert.equal(parseThinkingEffort('xh'), 'xhigh');
  assert.equal(parseThinkingEffort('ultra'), 'ultra');
  assert.equal(parseThinkingEffort('ultrathink'), 'ultrathink');
  assert.equal(parseThinkingEffort('invalid'), null);

  // P1-10 normalization checks
  const codexOpt = { id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh', 'ultra', 'auto'] };
  assert.equal(normalizeEffortValueForOption('ultra', codexOpt), 'ultra');
  assert.equal(normalizeEffortValueForOption('ultrathink', codexOpt), 'ultra');
  assert.equal(normalizeEffortValueForOption('auto', codexOpt), 'auto');
  const claudeOpt = { id: 'effort', values: ['low', 'high', 'ultrathink'] };
  assert.equal(normalizeEffortValueForOption('ultra', claudeOpt), 'ultrathink');
  assert.equal(normalizeEffortValueForOption('ultrathink', claudeOpt), 'ultrathink');
});

test('parseRewindTurnsArg validates range 1..10 and optional --files flag', () => {
  assert.deepEqual(parseRewindTurnsArg(''), { turns: 1, restoreFiles: false });
  assert.deepEqual(parseRewindTurnsArg('3'), { turns: 3, restoreFiles: false });
  assert.deepEqual(parseRewindTurnsArg('--files'), { turns: 1, restoreFiles: true });
  assert.deepEqual(parseRewindTurnsArg('2 --files'), { turns: 2, restoreFiles: true });
  assert.deepEqual(parseRewindTurnsArg('--files 2'), { turns: 2, restoreFiles: true });
  assert.ok(parseRewindTurnsArg('0').error);
  assert.ok(parseRewindTurnsArg('11').error);
  assert.ok(parseRewindTurnsArg('abc').error);
  assert.ok(parseRewindTurnsArg('1 2').error);
});

test('compareSemver, detectInstallMode, verifyTarballIntegrity, and formatGitUpdateError cover all release edge cases', async () => {
  assert.equal(compareSemver('1.2.3', '1.2.2'), 1);
  assert.equal(compareSemver('v1.2.2', '1.2.2'), 0);
  assert.equal(compareSemver('1.2.1', '1.2.2'), -1);
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
  // SemVer 2.0.0 prerelease ordering
  assert.equal(compareSemver('1.2.6', '1.2.6-beta.1'), 1);
  assert.equal(compareSemver('1.2.6-beta.1', '1.2.6'), -1);
  assert.equal(compareSemver('1.2.6-beta.10', '1.2.6-beta.2'), 1);
  assert.equal(compareSemver('1.2.6-rc.1', '1.2.6-beta.9'), 1);
  assert.equal(compareSemver('1.2.6-alpha.1', '1.2.6-alpha'), 1);

  assert.equal(detectInstallMode('/usr/local/lib/node_modules/t3-code-qqbot'), 'npm-global');
  assert.equal(detectInstallMode('C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\t3-code-qqbot'), 'npm-global');
  assert.equal(detectInstallMode('C:\\Tools\\t3-code-qqbot-v1.2.2'), 'standalone');
  // npx cache and local dev project node_modules must NOT be classified as npm-global
  assert.equal(
    detectInstallMode('C:\\Users\\demo\\AppData\\Local\\npm-cache\\_npx\\deadbeef\\node_modules\\t3-code-qqbot'),
    'standalone',
  );
  assert.equal(detectInstallMode('/home/dev/my-project/node_modules/t3-code-qqbot'), 'standalone');

  const tmpLocal = await mkdtemp(join(tmpdir(), 't3-qqbot-localdev-'));
  try {
    await writeFile(join(tmpLocal, 'package.json'), '{"name":"my-app"}');
    const localModDir = join(tmpLocal, 'node_modules', 't3-code-qqbot');
    await mkdir(localModDir, { recursive: true });
    assert.equal(detectInstallMode(localModDir), 'standalone');
  } finally {
    await rm(tmpLocal, { recursive: true, force: true });
  }

  // Tarball integrity verification
  const sample = Buffer.from('tarball-payload-bytes');
  const sha512 = createHash('sha512').update(sample).digest('base64');
  const sha1 = createHash('sha1').update(sample).digest('hex');
  assert.doesNotThrow(() => verifyTarballIntegrity(sample, { integrity: `sha512-${sha512}` }));
  assert.doesNotThrow(() => verifyTarballIntegrity(sample, { shasum: sha1 }));
  assert.throws(() => verifyTarballIntegrity(sample, { integrity: 'sha512-AAAA' }), /integrity/);
  assert.throws(() => verifyTarballIntegrity(sample, { shasum: '0000' }), /shasum/);
  assert.throws(() => verifyTarballIntegrity(sample, {}), /缺少完整性校验/);

  // Friendly Chinese git errors
  assert.match(formatGitUpdateError({ stderr: 'You are not currently on a branch.' }), /游离分支/);
  assert.match(formatGitUpdateError({ stderr: 'Not possible to fast-forward, aborting.' }), /分叉/);
});

test('createSlashCommandHandler executes /model, /think, /provider, /status, /new, /threads, /use, /tasks, /cancel, /rewind, and /compact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-slash-'));
  try {
    const cfg = parseConfig(
      {
        stateDir: join(dir, 'state'),
        t3: { origin: 'http://127.0.0.1:3773' },
        bridge: { port: 18773 },
        bindings: [{ scope: 'c2c:U1', workspace: dir, threadId: 'thread-main' }],
      },
      join(dir, 'config.json'),
    );
    const binding = cfg.bindings[0];
    const replies: string[] = [];
    const calls: { name: string; args: any }[] = [];
    let readProjectId: string | undefined = 'proj-1';
    let currentCfgModel = {
      instanceId: 'antigravity_demo',
      model: 'gemini-4-neon',
      options: [{ id: 'thought_level', value: 'high' }] as { id: string; value: string }[],
    };

    const mockObserver = {
      call: async (name: string, args: any) => {
        calls.push({ name, args });
        if (name === 'orchestrator_capabilities') return { providers: MOCK_PROVIDERS };
        if (name === 't3_thread_configure') {
          if (args.modelSelection) {
            currentCfgModel = {
              instanceId: args.modelSelection.instanceId ?? currentCfgModel.instanceId,
              model: args.modelSelection.model ?? currentCfgModel.model,
              options: args.modelSelection.options ?? [],
            };
            return { ok: true };
          }
          return {
            threadId: args.threadId,
            modelSelection: currentCfgModel,
          };
        }
        if (name === 't3_project_list') return { projects: [{ id: 'proj-1', workspaceRoot: dir }] };
        if (name === 't3_thread_launch') return { threadId: 'thread-new-1' };
        if (name === 't3_thread_list') {
          return {
            threads: [
              { threadId: 'thread-new-1', title: 'New Chat', status: 'idle' },
              { threadId: 'thread-main', title: 'Main Chat', status: 'idle' },
            ],
          };
        }
        if (name === 't3_thread_transfer') return { threadId: 'thread-rewound-1' };
        if (name === 't3_thread_interrupt') return { ok: true };
        if (name === 'task_cancel') return { ok: true };
        return {};
      },
      read: async (threadId: string, view?: string) => ({
        items:
          view === 'activity'
            ? [
                {
                  itemId: 'sub-uuid-2',
                  type: 'subagent',
                  status: 'running',
                  title: '背景编译任务',
                  runId: 'run-3',
                  position: 1,
                  text: null,
                },
              ]
            : [],
        recentRuns: [
          { runId: 'run-3', status: 'completed' },
          { runId: 'run-2', status: 'completed' },
          { runId: 'run-1', status: 'completed' },
        ],
        thread: {
          threadId,
          projectId: threadId === 'thread-foreign' ? 'proj-other' : readProjectId,
          itemCount: 12,
          pendingRequestCount: 0,
          pendingBackgroundTasks: [{ taskId: 'bg-uuid-1', kind: 'shell' }],
        },
      }),
    } as unknown as Observer;

    const rollbackCalls: { threadId: string; turns: number; restoreFiles: boolean }[] = [];
    const handler = createSlashCommandHandler({
      config: cfg,
      observer: mockObserver,
      stateDir: cfg.stateDir,
      sendReply: async text => {
        replies.push(text);
      },
      resolveActiveThread: async b => (await readActiveThreadOverride(cfg.stateDir, b.scopeHash)) ?? b.threadId!,
      setActiveThreadOverride: (b, id) => writeActiveThreadOverride(cfg.stateDir, b.scopeHash, id),
      rollbackTurns: async (threadId, turns, restoreFiles) => {
        rollbackCalls.push({ threadId, turns, restoreFiles });
        return {
          threadId,
          rolledBackTurns: turns,
          remainingTurns: 2,
          targetOrdinal: 2,
          checkpointId: 'cp-2',
          restoreFiles,
        };
      },
    });

    assert.equal(await handler({ name: 'help', args: '' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /\/model/);

    // P1-01: /model all must dynamically generate example (no hardcoded private instance) and include canRunChildTask=false providers
    assert.equal(await handler({ name: 'model', args: 'all' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /全部可用供应商与模型一览/);
    assert.match(replies.at(-1)!, /gpt-6\.2-sol/);
    assert.match(replies.at(-1)!, /claudeAgent/);
    assert.match(replies.at(-1)!, /\/model antigravity_demo\/gemini-4-neon/);
    const mentionedExamples = [...replies.at(-1)!.matchAll(/\/model\s+([^/\s]+)\//g)].map(m => m[1]);
    assert.ok(mentionedExamples.length > 0);
    for (const inst of mentionedExamples) {
      assert.ok(['antigravity_demo', 'codex', 'claudeAgent'].includes(inst), `unexpected example instance: ${inst}`);
    }

    // /model 4c reports fallback explicitly
    assert.equal(await handler({ name: 'model', args: '4c' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /当前实例无 4c（gemini-4-carbon），已回退至 gemini-4-neon/);

    assert.equal(await handler({ name: 'model', args: '4h xhigh' }, binding, 'c2c:U1'), 'handled');
    const cfgCall = calls.findLast(c => c.name === 't3_thread_configure' && c.args.modelSelection);
    assert.equal(cfgCall?.args.modelSelection.model, 'gemini-4-hydrogen');
    assert.deepEqual(cfgCall?.args.modelSelection.options, [{ id: 'thought_level', value: 'xhigh' }]);

    assert.equal(await handler({ name: 'think', args: 'l' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /low/);

    // /provider switch to codex falls back with explanation and preserves effort
    assert.equal(await handler({ name: 'provider', args: 'codex' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /新实例无模型 gemini-4-hydrogen，已回退默认模型：gpt-6\.2-sol/);
    assert.match(replies.at(-1)!, /思考强度：low/);

    // /think supports native effort value 'auto' and 'ultra' on codex
    assert.equal(await handler({ name: 'think', args: 'auto' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /已切换思考强度：auto/);
    assert.equal(await handler({ name: 'think', args: 'ultra' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /已切换思考强度：ultra/);

    // /think on a model with no effort options rejects cleanly instead of sending thought_level
    assert.equal(await handler({ name: 'provider', args: 'claudeAgent' }, binding, 'c2c:U1'), 'handled');
    const beforeThinkCount = calls.filter(c => c.name === 't3_thread_configure' && c.args.modelSelection).length;
    assert.equal(await handler({ name: 'think', args: 'high' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /不支持调整思考强度/);
    assert.equal(
      calls.filter(c => c.name === 't3_thread_configure' && c.args.modelSelection).length,
      beforeThinkCount,
    );

    // /tasks + /cancel <1-based index> and direct UUID
    assert.equal(await handler({ name: 'tasks', args: '' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /\[1\] bg-uuid-1/);
    assert.match(replies.at(-1)!, /\[2\] sub-uuid-2/);
    assert.equal(await handler({ name: 'cancel', args: '2' }, binding, 'c2c:U1'), 'handled');
    assert.equal(calls.at(-1)?.name, 'task_cancel');
    assert.equal(calls.at(-1)?.args.taskId, 'sub-uuid-2');
    assert.equal(await handler({ name: 'cancel', args: 'custom-uuid-9' }, binding, 'c2c:U1'), 'handled');
    assert.equal(calls.at(-1)?.args.taskId, 'custom-uuid-9');

    assert.equal(await handler({ name: 'new', args: '测试新对话' }, binding, 'c2c:U1'), 'handled');
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), 'thread-new-1');

    // Cross-project /use rejected
    assert.equal(await handler({ name: 'use', args: 'thread-foreign' }, binding, 'c2c:U1'), 'handled');
    assert.match(replies.at(-1)!, /属于其他项目.*已拒绝切换/);
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), 'thread-new-1');

    assert.equal(await handler({ name: 'threads', args: '' }, binding, 'c2c:U1'), 'handled');
    assert.equal(await handler({ name: 'use', args: '2' }, binding, 'c2c:U1'), 'handled');
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), 'thread-main');

    assert.equal(await handler({ name: 'rewind', args: '1' }, binding, 'c2c:U1'), 'handled');
    assert.deepEqual(rollbackCalls, [{ threadId: 'thread-main', turns: 1, restoreFiles: false }]);
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), 'thread-main');
    assert.match(replies.at(-1)!, /原地撤回最近 1 轮/);

    assert.equal(await handler({ name: 'use', args: 'main' }, binding, 'c2c:U1'), 'handled');
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), undefined);

    assert.equal(await handler({ name: 'cancel', args: '' }, binding, 'c2c:U1'), 'handled');
    assert.ok(calls.some(c => c.name === 't3_thread_interrupt'));

    assert.equal(await handler({ name: 'compact', args: '' }, binding, 'c2c:U1'), 'passthrough');

    // Verify /use <number> works even when a brand-new handler instance runs (cold cache auto-fetch)
    const coldReplies: string[] = [];
    const coldHandler = createSlashCommandHandler({
      config: cfg,
      observer: mockObserver,
      stateDir: cfg.stateDir,
      sendReply: async text => {
        coldReplies.push(text);
      },
      resolveActiveThread: async b => (await readActiveThreadOverride(cfg.stateDir, b.scopeHash)) ?? b.threadId!,
      setActiveThreadOverride: (b, id) => writeActiveThreadOverride(cfg.stateDir, b.scopeHash, id),
      rollbackTurns: async () => {
        throw new Error('unused');
      },
    });
    assert.equal(await coldHandler({ name: 'use', args: '1' }, binding, 'c2c:U1'), 'handled');
    assert.equal(await readActiveThreadOverride(cfg.stateDir, binding.scopeHash), 'thread-new-1');
    assert.match(coldReplies.at(-1)!, /已切换至 T3 会话：thread-new-1/);

    // P1-11: /status reports T3 offline error instead of misleading '空闲'
    const offlineReplies: string[] = [];
    const offlineHandler = createSlashCommandHandler({
      config: cfg,
      observer: {
        call: async () => {
          throw new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:3773');
        },
        read: async () => {
          throw new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:3773');
        },
      } as unknown as Observer,
      stateDir: cfg.stateDir,
      sendReply: async text => {
        offlineReplies.push(text);
      },
      resolveActiveThread: async () => 'thread-main',
      setActiveThreadOverride: async () => {},
      getThreadConfig: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:3773');
      },
      rollbackTurns: async () => {
        throw new Error('unused');
      },
    });
    assert.equal(await offlineHandler({ name: 'status', args: '' }, binding, 'c2c:U1'), 'handled');
    assert.match(offlineReplies.at(-1)!, /无法连接本地 T3 Code 服务/);
    assert.doesNotMatch(offlineReplies.at(-1)!, /空闲/);

    // P2-7: /update single-flight mutex blocks concurrent clicks
    const updateReplies: string[] = [];
    let releaseRegistry!: () => void;
    const registryServer = createServer((_req, res) => {
      new Promise<void>(resolveRelease => {
        releaseRegistry = resolveRelease;
      }).then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.0.0' }));
      });
    });
    await new Promise<void>(r => registryServer.listen(0, '127.0.0.1', r));
    const addr = registryServer.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const updateDeps = {
        config: cfg,
        observer: mockObserver,
        stateDir: cfg.stateDir,
        sendReply: async (text: string) => {
          updateReplies.push(text);
        },
        resolveActiveThread: async () => 'thread-main',
        setActiveThreadOverride: async () => {},
        rollbackTurns: async () => {
          throw new Error('unused');
        },
      };
      const first = handleSelfUpdate(updateDeps, {
        pkgRoot: dir,
        currentVersion: '1.2.6',
        registryUrl: `http://127.0.0.1:${addr.port}/latest`,
      });
      // Give first update a tick to enter in-flight state
      await new Promise(r => setTimeout(r, 20));
      await handleSelfUpdate(updateDeps, {
        pkgRoot: dir,
        currentVersion: '1.2.6',
        registryUrl: `http://127.0.0.1:${addr.port}/latest`,
      });
      assert.match(updateReplies.at(-1)!, /已有更新任务正在进行中/);
      releaseRegistry();
      await first;
    } finally {
      await new Promise<void>(r => registryServer.close(() => r()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
