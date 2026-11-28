import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Observer, parseSseJsonRpcResponse } from '../src/observe.ts';

test('parseSseJsonRpcResponse matches exact JSON-RPC id across multiline data frames and trailing notifications', () => {
  const sse = [
    ': keepalive comment',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":10}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0",',
    'data: "id": 7,',
    'data: "result": {"structuredContent": {"value": "matched"}}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":8,"result":{"structuredContent":{"value":"wrong-id"}}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"data":"trailing"}}',
    '',
  ].join('\n');

  const parsed = parseSseJsonRpcResponse(sse, 7, 'tools/call');
  assert.equal(parsed.id, 7);
  assert.deepEqual(parsed.result, { structuredContent: { value: 'matched' } });

  assert.throws(
    () => parseSseJsonRpcResponse('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n', 9, 'tools/call'),
    /no matching JSON-RPC response \(id=9\)/,
  );
  assert.throws(
    () => parseSseJsonRpcResponse(': comment only\n\n', 9, 'tools/call'),
    /empty SSE stream/,
  );
});

test('Observer revokes stale authSessionId on 401/404 retry and revokes active session on close', async () => {
  for (const statusCode of [401, 404] as const) {
    let issueCount = 0;
    let toolCalls = 0;
    const revoked: string[] = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': `mcp-${issueCount}` });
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
          res.writeHead(statusCode).end();
          return;
        }
        // Return SSE with multiline data + trailing notification
        const sse = [
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":1}}',
          '',
          'event: message',
          `data: {"jsonrpc":"2.0",`,
          `data: "id":${body.id},`,
          'data: "result":{"structuredContent":{"retried":true}}}',
          '',
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"done":true}}',
          '',
        ].join('\r\n');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const observer = new Observer(
      `http://127.0.0.1:${addr.port}`,
      async () => {
        issueCount++;
        return { token: `tok-${issueCount}`, sessionId: `auth-${statusCode}-${issueCount}` };
      },
      async sessionId => {
        revoked.push(sessionId);
      },
    );

    try {
      const result = await observer.call<{ retried: boolean }>('t3_project_list', {});
      assert.deepEqual(result, { retried: true });
      assert.equal(issueCount, 2);
      assert.deepEqual(revoked, [`auth-${statusCode}-1`]);

      await observer.close();
      assert.deepEqual(revoked, [`auth-${statusCode}-1`, `auth-${statusCode}-2`]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test('Observer revokes newly issued authSessionId when initialize or notifications/initialized fails', async () => {
  for (const failStage of ['initialize', 'initialized'] as const) {
    let issueCount = 0;
    const revoked: string[] = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'initialize') {
        if (failStage === 'initialize') {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mcp-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const observer = new Observer(
      `http://127.0.0.1:${addr.port}`,
      async () => {
        issueCount++;
        return { token: `tok-${issueCount}`, sessionId: `auth-fail-${failStage}-${issueCount}` };
      },
      async sessionId => {
        revoked.push(sessionId);
      },
    );

    try {
      await assert.rejects(() => observer.call('t3_project_list', {}), /HTTP 500/);
      assert.deepEqual(revoked, [`auth-fail-${failStage}-1`]);
    } finally {
      await observer.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test('Observer close() during in-flight connect() revokes newly issued session and prevents writing state', async () => {
  let resolveIssue!: (value: { token: string; sessionId: string }) => void;
  let issueStartedResolve!: () => void;
  const issueStarted = new Promise<void>(resolve => {
    issueStartedResolve = resolve;
  });
  const revoked: string[] = [];
  let httpHits = 0;

  const server = createServer((_req, res) => {
    httpHits++;
    res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mcp-late' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const observer = new Observer(
    `http://127.0.0.1:${addr.port}`,
    () => {
      issueStartedResolve();
      return new Promise(resolve => {
        resolveIssue = resolve;
      });
    },
    async sessionId => {
      revoked.push(sessionId);
    },
  );

  try {
    const callPromise = observer.call('t3_project_list', {});
    await issueStarted;

    // Close observer before issue() resolves
    await observer.close();
    resolveIssue({ token: 'late-token', sessionId: 'auth-late-1' });

    await assert.rejects(() => callPromise, /observer is closed/i);
    assert.deepEqual(revoked, ['auth-late-1']);
    assert.equal(httpHits, 0);

    // Subsequent calls after close also reject without issuing new sessions
    await assert.rejects(() => observer.call('t3_project_list', {}), /observer is closed/i);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
