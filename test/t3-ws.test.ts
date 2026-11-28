import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { Observer } from '../src/observe.ts';
import {
  createNativeThread,
  dispatchMessage,
  getThreadState,
  planCheckpointRollback,
  readReply,
  rollbackThreadTurns,
  settleNativeThread,
  setThreadModelSelection,
  stopNativeThread,
} from '../src/t3-ws.ts';
import type { ThreadRollbackProjection } from '../src/t3-ws.ts';

test('dispatchMessage and readReply stream text and exclude foreground completed subagents from backgroundTaskIds', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  let lastAuth = '';
  let dispatchCount = 0;

  wss.on('connection', (socket, req) => {
    lastAuth = String(req.headers.authorization ?? '');
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.dispatchCommand') {
        dispatchCount++;
        assert.equal(msg.payload.type, 'message.dispatch');
        assert.equal(msg.payload.deliveryIntent, 'steer');
        assert.equal(msg.payload.dispatchMode.type, 'start_immediately');
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: { _tag: 'Success', value: { sequence: 10 } },
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: {
              _tag: 'Success',
              value: {
                runs: [{ id: 'run-1', userMessageId: 'qq-message:key-1', status: 'running' }],
                turnItems: [],
              },
            },
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
        socket.send(
          JSON.stringify({
            _tag: 'Chunk',
            requestId: msg.id,
            values: [
              // Foreground subagent starts and finishes before run completes
              {
                kind: 'event',
                sequence: 11,
                event: {
                  type: 'turn-item.updated',
                  payload: {
                    id: 'sub-fg',
                    runId: 'run-1',
                    ordinal: 1,
                    type: 'subagent',
                    status: 'running',
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              {
                kind: 'event',
                sequence: 12,
                event: {
                  type: 'turn-item.updated',
                  payload: {
                    id: 'sub-fg',
                    runId: 'run-1',
                    ordinal: 1,
                    type: 'subagent',
                    status: 'completed',
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              // Background subagent stays running after parent run ends
              {
                kind: 'event',
                sequence: 13,
                event: {
                  type: 'turn-item.updated',
                  payload: {
                    id: 'sub-bg',
                    runId: 'run-1',
                    ordinal: 2,
                    type: 'subagent',
                    status: 'running',
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              {
                kind: 'event',
                sequence: 14,
                event: {
                  type: 'turn-item.updated',
                  payload: {
                    id: 'item-1',
                    runId: 'run-1',
                    ordinal: 3,
                    type: 'assistant_message',
                    status: 'running',
                    text: '你好，',
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              {
                kind: 'event',
                sequence: 15,
                event: {
                  type: 'turn-item.updated',
                  payload: {
                    id: 'item-1',
                    runId: 'run-1',
                    ordinal: 3,
                    type: 'assistant_message',
                    status: 'completed',
                    text: '你好，世界！',
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              {
                kind: 'event',
                sequence: 16,
                event: {
                  type: 'run.updated',
                  payload: {
                    id: 'run-1',
                    status: 'completed',
                    completedAt: new Date().toISOString(),
                  },
                },
              },
            ],
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const dispatched = await dispatchMessage(origin, 'tok-123', {
      threadId: 'thread-1',
      key: 'key-1',
      text: 'hi',
      attachments: [],
    });
    assert.equal(lastAuth, 'Bearer tok-123');
    assert.equal(dispatchCount, 1);
    assert.deepEqual(dispatched, { runId: 'run-1', sequence: 10, delivery: 'started' });

    const updates: string[] = [];
    const completed: string[] = [];
    let terminalStatus = '';
    const reply = await readReply(origin, 'tok-123', 'thread-1', 'run-1', {
      afterSequence: 10,
      onUpdate: item => updates.push(item.text),
      onMessage: async item => {
        completed.push(item.text);
      },
      onTerminal: run => {
        terminalStatus = run.status;
      },
    });
    assert.deepEqual(updates, ['你好，']);
    assert.deepEqual(completed, ['你好，世界！']);
    assert.equal(terminalStatus, 'completed');
    assert.equal(reply.body, '你好，世界！');
    assert.equal(reply.status, 'completed');
    assert.deepEqual(reply.backgroundTaskIds, ['sub-bg']);
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Observer reconnects and retries once on HTTP 401 session expiration', async () => {
  let issueCount = 0;
  let toolCalls = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': `sess-${issueCount}` });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(204).end();
      return;
    }
    if (body.method === 'tools/call') {
      toolCalls++;
      if (toolCalls === 1) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { ok: true } } }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const observer = new Observer(`http://127.0.0.1:${addr.port}`, async () => {
    issueCount++;
    return { token: `tok-${issueCount}`, sessionId: `auth-${issueCount}` };
  });

  try {
    const res = await observer.call<{ ok: boolean }>('t3_project_list', { limit: 1 });
    assert.deepEqual(res, { ok: true });
    assert.equal(issueCount, 2);
    assert.equal(toolCalls, 2);
  } finally {
    await observer.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('planCheckpointRollback handles baseline, multi-turn, consecutive rollback, active run guard, and --files check', () => {
  const baseProjection: ThreadRollbackProjection = {
    thread: { activeProviderThreadId: 'pt-1' },
    runs: [
      { id: 'run-4', ordinal: 4, status: 'completed' },
      { id: 'run-5', ordinal: 5, status: 'completed' },
      { id: 'run-6', ordinal: 6, status: 'completed' },
    ],
    checkpointScopes: [{ id: 'scope-root', providerThreadId: 'pt-1', kind: 'root_run' }],
    checkpoints: [
      { id: 'cp-0', scopeId: 'scope-root', runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status: 'missing' },
      { id: 'cp-4', scopeId: 'scope-root', runId: 'run-4', ordinalWithinScope: 4, appRunOrdinal: 4, status: 'missing' },
      { id: 'cp-5', scopeId: 'scope-root', runId: 'run-5', ordinalWithinScope: 5, appRunOrdinal: 5, status: 'missing' },
      { id: 'cp-6', scopeId: 'scope-root', runId: 'run-6', ordinalWithinScope: 6, appRunOrdinal: 6, status: 'missing' },
    ],
  };

  // Rewind 1 turn in conversation-only mode works even when checkpoints are 'missing'
  const r1 = planCheckpointRollback(baseProjection, 1, false);
  assert.deepEqual(r1.plan, {
    scopeId: 'scope-root',
    checkpointId: 'cp-5',
    targetOrdinal: 5,
    rolledBackTurns: 1,
    remainingTurns: 2,
    latestRolledBackRunId: 'run-6',
  });

  // Rewind all 3 turns goes to baseline (appRunOrdinal: null)
  const r3 = planCheckpointRollback(baseProjection, 3, false);
  assert.equal(r3.plan?.checkpointId, 'cp-0');
  assert.equal(r3.plan?.targetOrdinal, 0);
  assert.equal(r3.plan?.remainingTurns, 0);

  // Consecutive rewind after run-6 was rolled_back and cp-6 became stale
  const afterOne: ThreadRollbackProjection = {
    ...baseProjection,
    runs: [
      { id: 'run-4', ordinal: 4, status: 'completed' },
      { id: 'run-5', ordinal: 5, status: 'completed' },
      { id: 'run-6', ordinal: 6, status: 'rolled_back' },
    ],
    checkpoints: [
      { id: 'cp-0', scopeId: 'scope-root', runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status: 'missing' },
      { id: 'cp-4', scopeId: 'scope-root', runId: 'run-4', ordinalWithinScope: 4, appRunOrdinal: 4, status: 'missing' },
      { id: 'cp-5', scopeId: 'scope-root', runId: 'run-5', ordinalWithinScope: 5, appRunOrdinal: 5, status: 'missing' },
      { id: 'cp-6', scopeId: 'scope-root', runId: 'run-6', ordinalWithinScope: 6, appRunOrdinal: 6, status: 'stale' },
    ],
  };
  const rNext = planCheckpointRollback(afterOne, 1, false);
  assert.equal(rNext.plan?.checkpointId, 'cp-4');
  assert.equal(rNext.plan?.latestRolledBackRunId, 'run-5');
  assert.equal(rNext.plan?.remainingTurns, 1);

  // Single-turn thread can also rewind to baseline
  const singleTurn: ThreadRollbackProjection = {
    thread: { activeProviderThreadId: 'pt-1' },
    runs: [{ id: 'run-1', ordinal: 1, status: 'completed' }],
    checkpointScopes: [{ id: 'scope-root', providerThreadId: 'pt-1', kind: 'root_run' }],
    checkpoints: [
      { id: 'cp-0', scopeId: 'scope-root', runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status: 'ready' },
      { id: 'cp-1', scopeId: 'scope-root', runId: 'run-1', ordinalWithinScope: 1, appRunOrdinal: 1, status: 'ready' },
    ],
  };
  const rSingle = planCheckpointRollback(singleTurn, 1, false);
  assert.equal(rSingle.plan?.checkpointId, 'cp-0');
  assert.equal(rSingle.plan?.remainingTurns, 0);

  // --files rejected when checkpoints are 'missing'
  const rFilesMissing = planCheckpointRollback(baseProjection, 1, true);
  assert.match(rFilesMissing.error ?? '', /文件快照/);

  // Active running turn blocked with /stop hint
  const runningProj: ThreadRollbackProjection = {
    ...baseProjection,
    runs: [...baseProjection.runs, { id: 'run-7', ordinal: 7, status: 'running' }],
  };
  assert.match(planCheckpointRollback(runningProj, 1, false).error ?? '', /\/stop/);
});

test('rollbackThreadTurns dispatches native checkpoint.rollback and waits for rolled_back confirmation', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  let rolledBack = false;
  let dispatchedCommand: any = null;
  let pollCount = 0;

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        pollCount++;
        if (dispatchedCommand && pollCount >= 3) rolledBack = true;
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: {
              _tag: 'Success',
              value: {
                thread: { activeProviderThreadId: 'pt-1', rollbackFailure: null },
                runs: [
                  { id: 'run-1', ordinal: 1, status: 'completed' },
                  { id: 'run-2', ordinal: 2, status: rolledBack ? 'rolled_back' : 'completed' },
                ],
                checkpointScopes: [{ id: 'scope-root', providerThreadId: 'pt-1', kind: 'root_run' }],
                checkpoints: [
                  { id: 'cp-0', scopeId: 'scope-root', runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status: 'missing' },
                  { id: 'cp-1', scopeId: 'scope-root', runId: 'run-1', ordinalWithinScope: 1, appRunOrdinal: 1, status: 'missing' },
                  { id: 'cp-2', scopeId: 'scope-root', runId: 'run-2', ordinalWithinScope: 2, appRunOrdinal: 2, status: rolledBack ? 'stale' : 'missing' },
                ],
              },
            },
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.dispatchCommand') {
        dispatchedCommand = msg.payload;
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: { _tag: 'Success', value: { sequence: 99 } },
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await rollbackThreadTurns(origin, 'tok-rb', 'thread-1', {
      turns: 1,
      restoreFiles: false,
      pollIntervalMs: 20,
      timeoutMs: 5_000,
    });
    assert.equal(dispatchedCommand?.type, 'checkpoint.rollback');
    assert.equal(dispatchedCommand?.scopeId, 'scope-root');
    assert.equal(dispatchedCommand?.checkpointId, 'cp-1');
    assert.equal(dispatchedCommand?.restoreFiles, false);
    assert.equal(res.rolledBackTurns, 1);
    assert.equal(res.remainingTurns, 1);
    assert.equal(res.targetOrdinal, 1);
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('rollbackThreadTurns detects turn-0 baseline completion when rolled-back run is pruned and lastRunOrdinal becomes null', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  let dispatched = false;
  let pollCount = 0;

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        pollCount++;
        const done = dispatched && pollCount >= 3;
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: {
              _tag: 'Success',
              value: {
                thread: { activeProviderThreadId: 'pt-1', rollbackFailure: null },
                providerThreads: [{ id: 'pt-1', lastRunOrdinal: done ? null : 1, status: 'idle' }],
                runs: done
                  ? [{ id: 'run-2', ordinal: 2, status: 'rolled_back' }]
                  : [
                      { id: 'run-1', ordinal: 1, status: 'completed' },
                      { id: 'run-2', ordinal: 2, status: 'rolled_back' },
                    ],
                checkpointScopes: [{ id: 'scope-root', providerThreadId: 'pt-1', kind: 'root_run' }],
                checkpoints: [
                  { id: 'cp-0', scopeId: 'scope-root', runId: null, ordinalWithinScope: 0, appRunOrdinal: null, status: 'missing' },
                  { id: 'cp-1', scopeId: 'scope-root', runId: 'run-1', ordinalWithinScope: 1, appRunOrdinal: 1, status: 'missing' },
                ],
              },
            },
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.dispatchCommand') {
        dispatched = true;
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: { _tag: 'Success', value: { sequence: 100 } },
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await rollbackThreadTurns(origin, 'tok-rb0', 'thread-1', {
      turns: 1,
      restoreFiles: false,
      pollIntervalMs: 20,
      timeoutMs: 5_000,
    });
    assert.equal(res.targetOrdinal, 0);
    assert.equal(res.remainingTurns, 0);
    assert.equal(res.checkpointId, 'cp-0');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('native WS helpers create full-access threads, switch models, stop, and settle without MCP mode caps', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const dispatched: any[] = [];

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.dispatchCommand') {
        dispatched.push(msg.payload);
        socket.send(JSON.stringify({ _tag: 'Exit', requestId: msg.id, exit: { _tag: 'Success', value: { sequence: dispatched.length } } }));
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: {
              _tag: 'Success',
              value: {
                thread: {
                  id: msg.payload.threadId,
                  runtimeMode: 'full-access',
                  interactionMode: 'default',
                  providerInstanceId: 'antigravity_primary',
                  modelSelection: {
                    instanceId: 'antigravity_primary',
                    model: 'gemini-3.8-flash',
                    options: [{ id: 'thought_level', value: 'low' }],
                  },
                },
              },
            },
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const state = await getThreadState(origin, 'tok', 't-full');
    assert.equal(state.runtimeMode, 'full-access');
    assert.equal(state.modelSelection?.model, 'gemini-3.8-flash');

    const created = await createNativeThread(origin, 'tok', {
      projectId: 'proj-1',
      title: 'Full Access Thread',
      modelSelection: { instanceId: 'antigravity_primary', model: 'gemini-3.8-flash' },
    });
    assert.ok(created.threadId);
    assert.equal(dispatched[0]?.type, 'thread.create');
    assert.equal(dispatched[0]?.runtimeMode, 'full-access');
    assert.equal(dispatched[0]?.interactionMode, 'default');

    await setThreadModelSelection(origin, 'tok', 't-full', {
      instanceId: 'antigravity_secondary',
      model: 'gemini-4-neon',
      options: [{ id: 'thought_level', value: 'high' }],
    });
    assert.equal(dispatched[1]?.type, 'thread.model-selection.set');
    assert.equal(dispatched[1]?.modelSelection.model, 'gemini-4-neon');

    await stopNativeThread(origin, 'tok', 't-full', { reason: 'user stop', stopDelegatedTasks: true });
    assert.equal(dispatched[2]?.type, 'thread.stop');
    assert.equal(dispatched[2]?.stopDelegatedTasks, true);

    await settleNativeThread(origin, 'tok', 't-full');
    assert.equal(dispatched[3]?.type, 'thread.settle');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('readReply reconnects on abrupt WebSocket disconnect, resumes from cursor, and deduplicates completed items', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const observedAfterSequences: (number | undefined)[] = [];
  let connectionCount = 0;

  wss.on('connection', socket => {
    connectionCount++;
    const connNum = connectionCount;
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
        observedAfterSequences.push(msg.payload.afterSequence);
        const now = new Date().toISOString();
        if (connNum === 1) {
          socket.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: msg.id,
              values: [
                {
                  kind: 'event',
                  sequence: 21,
                  event: {
                    type: 'turn-item.updated',
                    payload: {
                      id: 'item-r1',
                      runId: 'run-rc',
                      ordinal: 1,
                      type: 'assistant_message',
                      status: 'running',
                      text: '上半段',
                      updatedAt: now,
                    },
                  },
                },
              ],
            }),
          );
          // Abruptly terminate socket mid-run
          setTimeout(() => socket.terminate(), 15);
        } else {
          // On reconnect, send a snapshot overlapping item-r1 + completion + terminal run
          socket.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: msg.id,
              values: [
                {
                  kind: 'snapshot',
                  snapshotSequence: 25,
                  projection: {
                    turnItems: [
                      {
                        id: 'item-r1',
                        runId: 'run-rc',
                        ordinal: 1,
                        type: 'assistant_message',
                        status: 'completed',
                        text: '上半段 + 下半段',
                        updatedAt: now,
                      },
                    ],
                    runs: [
                      {
                        id: 'run-rc',
                        status: 'completed',
                        completedAt: now,
                      },
                    ],
                  },
                },
              ],
            }),
          );
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const delivered: string[] = [];
    const updates: string[] = [];
    const reply = await readReply(origin, 'tok-rc', 'thread-rc', 'run-rc', {
      afterSequence: 20,
      onUpdate: item => updates.push(item.text),
      onMessage: async item => {
        delivered.push(item.text);
      },
    });
    assert.deepEqual(observedAfterSequences, [20, 21]);
    assert.deepEqual(updates, ['上半段']);
    assert.deepEqual(delivered, ['上半段 + 下半段']);
    assert.equal(reply.status, 'completed');
    assert.equal(reply.body, '上半段 + 下半段');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('readReply keeps cursor monotonic and ignores out-of-order stale turn-item updates', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const observedAfterSequences: (number | undefined)[] = [];
  let connCount = 0;

  wss.on('connection', socket => {
    connCount++;
    const connNum = connCount;
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
        observedAfterSequences.push(msg.payload.afterSequence);
        if (connNum === 1) {
          socket.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: msg.id,
              values: [
                {
                  kind: 'event',
                  sequence: 30,
                  event: {
                    type: 'turn-item.updated',
                    payload: {
                      id: 'item-ooo',
                      runId: 'run-ooo',
                      ordinal: 1,
                      type: 'assistant_message',
                      status: 'completed',
                      text: '最终完整回复',
                      updatedAt: '2026-11-28T10:00:05.000Z',
                    },
                  },
                },
                // Out-of-order event with lower sequence AND older updatedAt / non-terminal status
                {
                  kind: 'event',
                  sequence: 25,
                  event: {
                    type: 'turn-item.updated',
                    payload: {
                      id: 'item-ooo',
                      runId: 'run-ooo',
                      ordinal: 1,
                      type: 'assistant_message',
                      status: 'running',
                      text: '过时的半截文本',
                      updatedAt: '2026-11-28T10:00:01.000Z',
                    },
                  },
                },
                // Non-terminal stale event even with newer timestamp must not overwrite completed item
                {
                  kind: 'event',
                  sequence: 28,
                  event: {
                    type: 'turn-item.updated',
                    payload: {
                      id: 'item-ooo',
                      runId: 'run-ooo',
                      ordinal: 1,
                      type: 'assistant_message',
                      status: 'running',
                      text: '滞后非终态',
                      updatedAt: '2026-11-28T10:00:06.000Z',
                    },
                  },
                },
              ],
            }),
          );
          setTimeout(() => socket.terminate(), 15);
        } else {
          socket.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: msg.id,
              values: [
                {
                  kind: 'event',
                  sequence: 31,
                  event: {
                    type: 'run.updated',
                    payload: {
                      id: 'run-ooo',
                      status: 'completed',
                      completedAt: '2026-11-28T10:00:07.000Z',
                    },
                  },
                },
              ],
            }),
          );
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const updates: string[] = [];
    const reply = await readReply(origin, 'tok-ooo', 'thread-ooo', 'run-ooo', {
      afterSequence: 20,
      onUpdate: item => updates.push(item.text),
    });
    // Cursor stayed at max (30), NOT rolled back to 25 or 28
    assert.deepEqual(observedAfterSequences, [20, 30]);
    assert.deepEqual(updates, []);
    assert.equal(reply.body, '最终完整回复');
    assert.equal(reply.status, 'completed');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('readReply falls back to getThreadProjection when run.updated(completed) arrives before assistant body', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let projectionCalls = 0;

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
        socket.send(
          JSON.stringify({
            _tag: 'Chunk',
            requestId: msg.id,
            values: [
              {
                kind: 'event',
                sequence: 40,
                event: {
                  type: 'run.updated',
                  payload: {
                    id: 'run-early',
                    status: 'completed',
                    completedAt: '2026-11-28T10:05:00.000Z',
                  },
                },
              },
            ],
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        projectionCalls++;
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: {
              _tag: 'Success',
              value: {
                runs: [{ id: 'run-early', status: 'completed', completedAt: '2026-11-28T10:05:00.000Z' }],
                turnItems: [
                  {
                    id: 'item-fallback-1',
                    runId: 'run-early',
                    ordinal: 1,
                    type: 'assistant_message',
                    status: 'completed',
                    text: '通过 getThreadProjection 兜底恢复的正文',
                    updatedAt: '2026-11-28T10:05:00.000Z',
                  },
                ],
              },
            },
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const delivered: string[] = [];
    const reply = await readReply(origin, 'tok-early', 'thread-early', 'run-early', {
      onMessage: async item => {
        delivered.push(item.text);
      },
    });
    assert.equal(projectionCalls, 1);
    assert.equal(reply.body, '通过 getThreadProjection 兜底恢复的正文');
    assert.deepEqual(delivered, ['通过 getThreadProjection 兜底恢复的正文']);
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('readReply detects half-open WebSocket via missed ping/pong and reconnects cleanly', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let upgradeCount = 0;
  let halfOpenSocket: { destroy(): void } | undefined;

  server.on('upgrade', (req, socket, head) => {
    upgradeCount++;
    if (upgradeCount === 1) {
      halfOpenSocket = socket;
      // Simulate a half-open connection: complete WS handshake manually and ignore all ping frames (never send pong)
      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.on('data', () => {});
      socket.on('error', () => {});
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString());
        if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
          const now = new Date().toISOString();
          ws.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: msg.id,
              values: [
                {
                  kind: 'event',
                  sequence: 50,
                  event: {
                    type: 'turn-item.updated',
                    payload: {
                      id: 'item-ping-ok',
                      runId: 'run-ping',
                      ordinal: 1,
                      type: 'assistant_message',
                      status: 'completed',
                      text: '重连后恢复成功',
                      updatedAt: now,
                    },
                  },
                },
                {
                  kind: 'event',
                  sequence: 51,
                  event: {
                    type: 'run.updated',
                    payload: { id: 'run-ping', status: 'completed', completedAt: now },
                  },
                },
              ],
            }),
          );
        }
      });
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const reply = await readReply(origin, 'tok-ping', 'thread-ping', 'run-ping', {
      pingIntervalMs: 30,
      maxMissedPongs: 2,
      lifetimeMs: 5_000,
    });
    assert.equal(upgradeCount, 2);
    assert.equal(reply.body, '重连后恢复成功');
    assert.equal(reply.status, 'completed');
  } finally {
    halfOpenSocket?.destroy();
    wss.close();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('dispatchMessage reports steered/parked/fallback-queued outcomes accurately', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const seenPayloads: any[] = [];
  let scenario: 'steered' | 'parked' | 'fallback_queue' = 'steered';

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.dispatchCommand') {
        seenPayloads.push(msg.payload);
        if (scenario === 'fallback_queue' && msg.payload.deliveryIntent === 'steer') {
          socket.send(
            JSON.stringify({
              _tag: 'Exit',
              requestId: msg.id,
              exit: {
                _tag: 'Failure',
                cause: [{ _tag: 'Fail', error: { message: 'Target run run-active is waiting and cannot be steered.' } }],
              },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            _tag: 'Exit',
            requestId: msg.id,
            exit: { _tag: 'Success', value: { sequence: seenPayloads.length * 10 } },
          }),
        );
      } else if (msg._tag === 'Request' && msg.tag === 'orchestration.getThreadProjection') {
        if (scenario === 'steered') {
          socket.send(
            JSON.stringify({
              _tag: 'Exit',
              requestId: msg.id,
              exit: {
                _tag: 'Success',
                value: {
                  runs: [{ id: 'run-active', userMessageId: 'qq-message:prev', status: 'running' }],
                  turnItems: [{ id: 'ui-2', messageId: 'qq-message:k-steer', runId: 'run-active', inputIntent: 'steer' }],
                },
              },
            }),
          );
        } else if (scenario === 'parked') {
          socket.send(
            JSON.stringify({
              _tag: 'Exit',
              requestId: msg.id,
              exit: {
                _tag: 'Success',
                value: {
                  runs: [
                    { id: 'run-active', userMessageId: 'qq-message:prev', status: 'starting' },
                    {
                      id: 'run-parked',
                      userMessageId: 'qq-message:k-park',
                      status: 'queued',
                      steerWhenReadyRunId: 'run-active',
                    },
                  ],
                  turnItems: [],
                },
              },
            }),
          );
        } else {
          socket.send(
            JSON.stringify({
              _tag: 'Exit',
              requestId: msg.id,
              exit: {
                _tag: 'Success',
                value: {
                  runs: [
                    { id: 'run-active', userMessageId: 'qq-message:prev', status: 'waiting' },
                    { id: 'run-queued-fb', userMessageId: 'qq-message:k-fb', status: 'queued' },
                  ],
                  turnItems: [],
                },
              },
            }),
          );
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    scenario = 'steered';
    const rSteer = await dispatchMessage(origin, 'tok', {
      threadId: 't1',
      key: 'k-steer',
      text: '改用 Python',
      attachments: [],
    });
    assert.deepEqual(rSteer, { runId: 'run-active', sequence: 10, delivery: 'steered' });

    scenario = 'parked';
    const rPark = await dispatchMessage(origin, 'tok', {
      threadId: 't1',
      key: 'k-park',
      text: '顺便加单测',
      attachments: [],
    });
    assert.deepEqual(rPark, {
      runId: 'run-parked',
      sequence: 20,
      delivery: 'queued',
      steerWhenReadyRunId: 'run-active',
    });

    scenario = 'fallback_queue';
    const rFb = await dispatchMessage(origin, 'tok', {
      threadId: 't1',
      key: 'k-fb',
      text: '等下再做这个',
      attachments: [],
    });
    assert.deepEqual(rFb, { runId: 'run-queued-fb', sequence: 40, delivery: 'queued' });
    assert.equal(seenPayloads[2]?.deliveryIntent, 'steer');
    assert.equal(seenPayloads[3]?.dispatchMode?.type, 'queue_after_active');
    assert.equal(seenPayloads[3]?.commandId, 'qq:k-fb:queue');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('readReply resolves as missing on synchronized snapshot when abortIfMissingInSnapshot is enabled', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  wss.on('connection', socket => {
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg._tag === 'Request' && msg.tag === 'orchestration.subscribeThread') {
        socket.send(
          JSON.stringify({
            _tag: 'Chunk',
            requestId: msg.id,
            values: [
              {
                kind: 'snapshot',
                snapshotSequence: 90,
                projection: {
                  runs: [{ id: 'run-newer', status: 'completed', completedAt: new Date().toISOString() }],
                  turnItems: [],
                },
              },
              { kind: 'synchronized' },
            ],
          }),
        );
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const reply = await readReply(origin, 'tok', 't-old', 'run-pruned', {
      afterSequence: 10,
      abortIfMissingInSnapshot: true,
      lifetimeMs: 5_000,
    });
    assert.equal(reply.status, 'missing');
    assert.equal(reply.body, '');
  } finally {
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
