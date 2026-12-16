'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mockClient } = require('aws-sdk-client-mock');
const {
  SQSClient,
  CreateQueueCommand,
  GetQueueUrlCommand,
  SendMessageCommand,
  SendMessageBatchCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  ReceiveMessageCommand,
} = require('@aws-sdk/client-sqs');

const SQS = require('../..');

const PROD_URL = (name) => `https://sqs.us-east-1.amazonaws.com/399771530480/${name}`;
const DEV_URL = (name) => `https://sqs.ap-south-1.amazonaws.com/118504557815/${name}`;

function setup(config = {}) {
  const emitter = new EventEmitter();
  const events = { log: [], success: [], error: [] };
  Object.keys(events).forEach((k) => emitter.on(k, (e) => events[k].push(e)));
  const sqs = new SQS('sqs', emitter, config);
  return { sqs, events, emitter };
}

function body(input) {
  return JSON.parse(input.MessageBody);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await wait(10);
  }
  throw new Error('timed out waiting');
}

let sqsMock;
let savedEnv;

beforeEach(() => {
  sqsMock = mockClient(SQSClient);
  savedEnv = { ...process.env };
  delete process.env.AWS_ENDPOINT_URL;
  delete process.env.AWS_ENDPOINT_URL_SQS;
});

afterEach(() => {
  sqsMock.restore();
  process.env = savedEnv;
});

describe('module exports', () => {
  it('works as require(), require().default, destructured default and named', () => {
    const mod = require('../..');
    assert.equal(typeof mod, 'function');
    assert.equal(mod.default, mod);
    const { default: D, SQS: N } = mod;
    assert.equal(D, mod);
    assert.equal(N, mod);
    assert.equal(mod.__esModule, true);
  });

  it('works through TypeScript esModuleInterop helpers', () => {
    // what tsc emits for `import SQS from '@quizizz/sqs'`
    const importDefault = (m) => (m && m.__esModule ? m : { default: m });
    assert.equal(importDefault(require('../..')).default, SQS);
  });

  it('pulls in no aws-sdk v2', () => {
    assert.throws(() => require.resolve('aws-sdk'), /Cannot find module/);
  });
});

describe('init', () => {
  it('creates a client with the configured region and emits a log', async () => {
    const { sqs, events } = setup({ region: 'ap-south-1' });
    const res = await sqs.init();
    assert.equal(res, sqs);
    assert.ok(sqs.getClient() instanceof SQSClient);
    assert.equal(await sqs.getClient().config.region(), 'ap-south-1');
    assert.equal(events.log.length, 1);
    assert.match(events.log[0].message, /Connected on SQS:sqs/);
    assert.equal(events.log[0].data.accountId, undefined, 'default account is not logged as in use');
    assert.equal(sqsMock.calls().length, 0, 'init makes no AWS call');
  });

  it('logs the accountId when one is given', async () => {
    const { sqs, events } = setup({ accountId: '118504557815' });
    await sqs.init();
    assert.equal(events.log[0].data.accountId, '118504557815');
  });

  it('defaults to us-east-1 and the prod account', async () => {
    const { sqs } = setup();
    await sqs.init();
    assert.equal(await sqs.getClient().config.region(), 'us-east-1');
    assert.equal(sqs.getQueueUrl('q'), PROD_URL('q'));
  });

  it('takes region and accountId arguments (1.0.x signature)', async () => {
    const { sqs } = setup();
    await sqs.init('ap-south-1', '118504557815');
    assert.equal(sqs.getQueueUrl('q'), DEV_URL('q'));
  });

  it('uses AWS_ENDPOINT_URL_SQS / config.endpoint for queue URLs', async () => {
    process.env.AWS_ENDPOINT_URL_SQS = 'http://localhost:4566';
    const { sqs } = setup();
    await sqs.init();
    assert.equal(sqs.getQueueUrl('q'), 'http://localhost:4566/399771530480/q');
  });

  it('maps aws-sdk v2 credentials, maxRetries and httpOptions', async () => {
    const { sqs } = setup({
      accessKeyId: 'AKIDTEST',
      secretAccessKey: 'secret',
      maxRetries: 2,
      httpOptions: { timeout: 1234 },
    });
    await sqs.init();
    const creds = await sqs.getClient().config.credentials();
    assert.equal(creds.accessKeyId, 'AKIDTEST');
    assert.equal(await sqs.getClient().config.maxAttempts(), 3);
  });
});

describe('httpOptions.timeout', () => {
  it('fails a request that takes longer', async () => {
    sqsMock.restore();
    const server = require('node:http').createServer((req, res) => {
      setTimeout(() => res.end('{}'), 2000).unref();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { sqs, events } = setup({
        endpoint: `http://127.0.0.1:${server.address().port}`,
        accessKeyId: 'x',
        secretAccessKey: 'y',
        maxRetries: 0,
        httpOptions: { timeout: 200 },
      });
      await sqs.init();
      const started = Date.now();
      await assert.rejects(sqs.publish('q', {}, {}, false), { name: 'TimeoutError' });
      assert.ok(Date.now() - started < 1500);
      assert.equal(events.error.length, 1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('createQueue', () => {
  it('creates the queue with string attributes and remembers its URL', async () => {
    sqsMock.on(CreateQueueCommand).resolves({ QueueUrl: DEV_URL('jobs.fifo') });
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.createQueue('jobs.fifo', { FifoQueue: 'true', VisibilityTimeout: 30 });
    const call = sqsMock.commandCalls(CreateQueueCommand)[0];
    assert.deepEqual(call.args[0].input, {
      QueueName: 'jobs.fifo',
      Attributes: { FifoQueue: 'true', VisibilityTimeout: '30' },
    });
    assert.equal(sqs.getQueueUrl('jobs.fifo'), DEV_URL('jobs.fifo'));
    assert.match(events.log.at(-1).message, /Created queue jobs.fifo/);
  });

  it('emits and rethrows errors', async () => {
    sqsMock.on(CreateQueueCommand).rejects(new Error('denied'));
    const { sqs, events } = setup();
    await sqs.init();
    await assert.rejects(sqs.createQueue('q'), /denied/);
    assert.equal(events.error.length, 1);
    assert.equal(events.error[0].data.name, 'q');
  });
});

describe('createQueue on an existing queue with other attributes', () => {
  it('uses the existing queue (GetQueueUrl) instead of failing', async () => {
    sqsMock.on(CreateQueueCommand).rejects(Object.assign(new Error('exists'), { name: 'QueueNameExists' }));
    sqsMock.on(GetQueueUrlCommand).resolves({ QueueUrl: DEV_URL('q') });
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.createQueue('q', { VisibilityTimeout: 10800 });
    assert.equal(events.error.length, 0);
    assert.match(events.log.at(-1).message, /exists, using it as is \(CreateQueue: QueueNameExists\)/);
    assert.equal(sqs.getQueueUrl('q'), DEV_URL('q'));
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 1);
  });

  it('uses an existing FIFO queue created without FifoQueue (InvalidParameterValue)', async () => {
    sqsMock.on(CreateQueueCommand).rejects(Object.assign(new Error('Can only include alphanumeric characters'), { name: 'InvalidParameterValue' }));
    sqsMock.on(GetQueueUrlCommand).resolves({ QueueUrl: DEV_URL('lt.fifo') });
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.createQueue('lt.fifo');
    assert.equal(events.error.length, 0);
    assert.equal(sqs.getQueueUrl('lt.fifo'), DEV_URL('lt.fifo'));
  });

  it('rethrows the CreateQueue error when the queue does not exist either', async () => {
    sqsMock.on(CreateQueueCommand).rejects(Object.assign(new Error('bad name'), { name: 'InvalidParameterValue' }));
    sqsMock.on(GetQueueUrlCommand).rejects(Object.assign(new Error('no such queue'), { name: 'QueueDoesNotExist' }));
    const { sqs, events } = setup();
    await sqs.init();
    await assert.rejects(sqs.createQueue('new.fifo'), /bad name/);
    assert.equal(events.error.length, 1);
    assert.equal(events.error[0].err.message, 'bad name');
  });
});

describe('queue URL resolution', () => {
  it('asks AWS once (GetQueueUrl) when no accountId was configured', async () => {
    sqsMock.on(GetQueueUrlCommand).resolves({ QueueUrl: DEV_URL('q') });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm' });
    const { sqs } = setup({ region: 'ap-south-1' });
    await sqs.init();
    await sqs.publish('q', { a: 1 });
    await sqs.publish('q', { a: 2 });
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 1);
    const sends = sqsMock.commandCalls(SendMessageCommand);
    assert.equal(sends[0].args[0].input.QueueUrl, DEV_URL('q'));
    assert.equal(sends[1].args[0].input.QueueUrl, DEV_URL('q'));
    assert.equal(await sqs.resolveQueueUrl('q'), DEV_URL('q'));
  });

  it('does not call GetQueueUrl after createQueue', async () => {
    sqsMock.on(CreateQueueCommand).resolves({ QueueUrl: DEV_URL('q') });
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs } = setup();
    await sqs.init();
    await sqs.createQueue('q');
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 0);
    assert.equal(sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.QueueUrl, DEV_URL('q'));
  });

  it('builds the URL without AWS calls when accountId is configured', async () => {
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs } = setup({ region: 'ap-south-1', accountId: '118504557815' });
    await sqs.init();
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 0);
    assert.equal(sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.QueueUrl, DEV_URL('q'));
  });

  it('falls back to the built URL (and emits) when GetQueueUrl fails', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(new Error('AccessDenied'));
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.QueueUrl, PROD_URL('q'));
    assert.equal(events.error[0].data.during, 'GetQueueUrl');
  });

  it('shares one GetQueueUrl between simultaneous calls', async () => {
    sqsMock.on(GetQueueUrlCommand).resolves({ QueueUrl: DEV_URL('q') });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: '1' });
    const { sqs } = setup();
    await sqs.init();
    await Promise.all(Array.from({ length: 50 }, () => sqs.publish('q', {})));
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 1);
    const urls = sqsMock.commandCalls(SendMessageCommand).map((c) => c.args[0].input.QueueUrl);
    assert.equal(urls.length, 50);
    assert.ok(urls.every((url) => url === DEV_URL('q')));
  });

  it('emits one error when simultaneous calls share a failed GetQueueUrl', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(new Error('AccessDenied'));
    sqsMock.on(SendMessageCommand).resolves({ MessageId: '1' });
    const { sqs, events } = setup();
    await sqs.init();
    await Promise.all(Array.from({ length: 50 }, () => sqs.publish('q', {})));
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 1);
    assert.equal(events.error.length, 1);
    assert.equal(sqsMock.commandCalls(SendMessageCommand).length, 50);
  });

  it('does not retry a failed GetQueueUrl on every call, and emits once', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(new Error('AccessDenied'));
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.publish('q', {});
    await sqs.publish('q', {});
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 1);
    assert.equal(sqsMock.commandCalls(SendMessageCommand).length, 3);
    assert.equal(events.error.length, 1);
  });

  it('retries a failed GetQueueUrl after a minute, logging instead of emitting', async () => {
    sqsMock.on(GetQueueUrlCommand).rejects(new Error('AccessDenied'));
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs, events } = setup();
    await sqs.init();
    await sqs.publish('q', {});
    sqs.lookupFailedAt.q -= 61_000;
    await sqs.publish('q', {});
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 2);
    assert.equal(events.error.length, 1);
    assert.ok(events.log.some((e) => /failed again/.test(e.message)));
  });

  it('uses the real URL once a retried GetQueueUrl succeeds', async () => {
    sqsMock.on(GetQueueUrlCommand)
      .rejectsOnce(new Error('Throttling'))
      .resolves({ QueueUrl: DEV_URL('q') });
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs } = setup();
    await sqs.init();
    await sqs.publish('q', {});
    sqs.lookupFailedAt.q -= 61_000;
    await sqs.publish('q', {});
    await sqs.publish('q', {});
    const urls = sqsMock.commandCalls(SendMessageCommand).map((c) => c.args[0].input.QueueUrl);
    assert.deepEqual(urls, [PROD_URL('q'), DEV_URL('q'), DEV_URL('q')]);
    assert.equal(sqsMock.commandCalls(GetQueueUrlCommand).length, 2);
  });

  it('ignores a 0.3.x queue-name prefix passed to init', async () => {
    const { sqs, events } = setup();
    await sqs.init('myapp-');
    assert.equal(sqs.getQueueUrl('x'), PROD_URL('x'));
    assert.ok(events.log.some((e) => /not an AWS region/.test(e.message)));
  });

  it('still accepts a real region passed to init', async () => {
    const { sqs } = setup();
    await sqs.init('ap-south-1', '118504557815');
    assert.equal(sqs.getQueueUrl('x'), DEV_URL('x'));
  });

  it('getQueueUrl stays synchronous and returns a string', async () => {
    const { sqs } = setup();
    await sqs.init();
    assert.equal(typeof sqs.getQueueUrl('x'), 'string');
  });
});

describe('publish', () => {
  it('sends { content, meta } with an optional delay and returns the response', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'id-1' });
    const { sqs } = setup({ accountId: '399771530480' });
    await sqs.init();
    const res = await sqs.publish('q', { api: 'x' }, { m: 1 }, true, { delay: 5 });
    assert.equal(res.MessageId, 'id-1');
    const input = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.equal(input.QueueUrl, PROD_URL('q'));
    assert.equal(input.DelaySeconds, 5);
    assert.deepEqual(body(input), { content: { api: 'x' }, meta: { m: 1 } });
  });

  it('defaults meta to {} and sets no DelaySeconds', async () => {
    sqsMock.on(SendMessageCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    await sqs.publish('q', { a: 1 });
    const input = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.equal(input.DelaySeconds, undefined);
    assert.deepEqual(body(input), { content: { a: 1 }, meta: {} });
  });

  it('handle=true: emits the error and resolves undefined (as 0.x/1.0.x)', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('boom'));
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    assert.equal(await sqs.publish('q', { a: 1 }), undefined);
    assert.equal(events.error.length, 1);
    assert.equal(events.error[0].data.queueName, 'q');
    assert.equal(events.error[0].err.message, 'boom');
  });

  it('handle=false: emits the error and rejects', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('boom'));
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    await assert.rejects(sqs.publish('q', {}, {}, false), /boom/);
    assert.equal(events.error.length, 1);
  });
});

describe('publishFlattened', () => {
  it('sends { ...content, meta }', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'f' });
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    await sqs.publishFlattened('q', { api: 'x', request: { y: 1 } }, { m: 2 }, true, { delay: 1 });
    const input = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.deepEqual(body(input), { api: 'x', request: { y: 1 }, meta: { m: 2 } });
    assert.equal(input.DelaySeconds, 1);
  });
});

describe('publishBatch', () => {
  it('sends one entry per content with unique ids and the delay', async () => {
    sqsMock.on(SendMessageBatchCommand).resolves({ Successful: [{}, {}], Failed: [] });
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const res = await sqs.publishBatch('q', [{ a: 1 }, { a: 2 }], { m: 1 }, true, { delay: 3 });
    assert.equal(res.Successful.length, 2);
    const { Entries } = sqsMock.commandCalls(SendMessageBatchCommand)[0].args[0].input;
    assert.equal(Entries.length, 2);
    assert.notEqual(Entries[0].Id, Entries[1].Id);
    assert.deepEqual(body(Entries[1]), { content: { a: 2 }, meta: { m: 1 } });
    assert.equal(Entries[0].DelaySeconds, 3);
    assert.equal(events.error.length, 0);
  });

  it('emits an error for entries SQS rejected', async () => {
    sqsMock.on(SendMessageBatchCommand).resolves({
      Successful: [],
      Failed: [{ Id: 'x', Code: 'InvalidParameterValue', SenderFault: true }],
    });
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const res = await sqs.publishBatch('q', [{ a: 1 }]);
    assert.equal(res.Failed.length, 1);
    assert.equal(events.error.length, 1);
    assert.match(events.error[0].err.message, /failed for 1 of 1/);
  });

  it('handle=true resolves undefined on error (as 0.x/1.0.x); handle=false rejects', async () => {
    sqsMock.on(SendMessageBatchCommand).rejects(new Error('boom'));
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    assert.equal(await sqs.publishBatch('q', [{}]), undefined);
    await assert.rejects(sqs.publishBatch('q', [{}], {}, false), /boom/);
  });
});

describe('publishFifo', () => {
  it('sets MessageGroupId and MessageDeduplicationId from group', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'ff' });
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const res = await sqs.publishFifo('q.fifo', { a: 1 }, { m: 1 }, { name: 'g', id: 'd' });
    assert.equal(res.MessageId, 'ff');
    const input = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.equal(input.MessageGroupId, 'g');
    assert.equal(input.MessageDeduplicationId, 'd');
    assert.deepEqual(body(input), { content: { a: 1 }, meta: { m: 1 } });
  });

  it('handle=false rejects, handle=true resolves undefined', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('boom'));
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    assert.equal(await sqs.publishFifo('q.fifo', {}, {}, { name: 'g', id: 'd' }), undefined);
    await assert.rejects(sqs.publishFifo('q.fifo', {}, {}, { name: 'g', id: 'd' }, false), /boom/);
    assert.equal(events.error.length, 2);
  });
});

describe('subscribe', () => {
  function receiveOnce(messages) {
    let sent = false;
    sqsMock.on(ReceiveMessageCommand).callsFake(async () => {
      if (!sent) {
        sent = true;
        return { Messages: messages };
      }
      await wait(20);
      return { Messages: [] };
    });
  }

  const message = (id, content) => ({
    MessageId: id,
    ReceiptHandle: `rh-${id}`,
    Body: JSON.stringify({ content, meta: {} }),
    Attributes: { ApproximateReceiveCount: '1' },
    MessageAttributes: {},
  });

  it('ack() deletes the message; data/metadata are passed to the callback', async () => {
    receiveOnce([message('m1', { api: 'x' })]);
    sqsMock.on(DeleteMessageCommand).resolves({});
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const seen = [];
    const consumer = await sqs.subscribe('q', (msg, meta) => {
      seen.push({ data: msg.data, meta });
      msg.ack();
    });
    try {
      await waitFor(() => sqsMock.commandCalls(DeleteMessageCommand).length === 1);
      assert.deepEqual(seen[0].data, { content: { api: 'x' }, meta: {} });
      assert.equal(seen[0].meta.id, 'm1');
      assert.equal(seen[0].meta.handle, 'rh-m1');
      assert.deepEqual(seen[0].meta.queueAttributes, { ApproximateReceiveCount: '1' });
      const del = sqsMock.commandCalls(DeleteMessageCommand)[0].args[0].input;
      assert.deepEqual(del, { QueueUrl: PROD_URL('q').replace('399771530480', '1'), ReceiptHandle: 'rh-m1' });
      assert.match(events.success[0].message, /Subscribed to/);
      const receive = sqsMock.commandCalls(ReceiveMessageCommand)[0].args[0].input;
      assert.equal(receive.MaxNumberOfMessages, 10);
      assert.equal(receive.WaitTimeSeconds, 20);
    } finally {
      consumer.stop();
    }
  });

  it('ack(value) still deletes (the argument is ignored)', async () => {
    receiveOnce([message('m2', {})]);
    sqsMock.on(DeleteMessageCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', (msg) => msg.ack({ some: 'result' }));
    try {
      await waitFor(() => sqsMock.commandCalls(DeleteMessageCommand).length === 1);
    } finally {
      consumer.stop();
    }
  });

  it('nack(err) does not delete and emits the error', async () => {
    receiveOnce([message('m3', {})]);
    sqsMock.on(DeleteMessageCommand).resolves({});
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', (msg) => msg.nack(new Error('bad message')));
    try {
      await waitFor(() => events.error.length === 1);
      assert.match(events.error[0].err.message, /bad message/);
      assert.equal(events.error[0].data.queueName, 'q');
      await wait(50);
      assert.equal(sqsMock.commandCalls(DeleteMessageCommand).length, 0);
    } finally {
      consumer.stop();
    }
  });

  it('nack() without an error uses a default error', async () => {
    receiveOnce([message('m4', {})]);
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', (msg) => msg.nack());
    try {
      await waitFor(() => events.error.length === 1);
      assert.match(events.error[0].err.message, /Unable to process message/);
    } finally {
      consumer.stop();
    }
  });

  it('passes maxInProgress as batchSize and other options to sqs-consumer', async () => {
    receiveOnce([]);
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', () => {}, {
      maxInProgress: 3,
      visibilityTimeout: 45,
      messageAttributeNames: ['All'],
    });
    try {
      await waitFor(() => sqsMock.commandCalls(ReceiveMessageCommand).length >= 1);
      const input = sqsMock.commandCalls(ReceiveMessageCommand)[0].args[0].input;
      assert.equal(input.MaxNumberOfMessages, 3);
      assert.equal(input.VisibilityTimeout, 45);
      assert.deepEqual(input.MessageAttributeNames, ['All']);
    } finally {
      consumer.stop();
    }
  });

  it('emits receive errors', async () => {
    sqsMock.on(ReceiveMessageCommand).rejects(Object.assign(new Error('throttled'), { name: 'ThrottlingException' }));
    const { sqs, events } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', () => {});
    try {
      await waitFor(() => events.error.length >= 1);
      assert.match(events.error[0].err.message, /throttled/);
    } finally {
      consumer.stop();
    }
  });

  it('resolves with the started consumer, which has isRunning and status', async () => {
    receiveOnce([]);
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const consumer = await sqs.subscribe('q', () => {});
    assert.equal(consumer.isRunning, true);
    assert.equal(consumer.status.isRunning, true);
    const stopped = new Promise((r) => consumer.once('stopped', r));
    consumer.stop();
    await stopped;
    assert.equal(consumer.isRunning, false);
  });
});

describe('deleteMessage / returnMessage', () => {
  it('deleteMessage sends DeleteMessage with the receipt handle', async () => {
    sqsMock.on(DeleteMessageCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    await sqs.deleteMessage('q', 'mid', 'rh');
    assert.equal(sqsMock.commandCalls(DeleteMessageCommand)[0].args[0].input.ReceiptHandle, 'rh');
  });

  it('returnMessage sets visibility timeout 0', async () => {
    sqsMock.on(ChangeMessageVisibilityCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    await sqs.returnMessage('q', 'mid', 'rh');
    assert.deepEqual(sqsMock.commandCalls(ChangeMessageVisibilityCommand)[0].args[0].input, {
      QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q',
      ReceiptHandle: 'rh',
      VisibilityTimeout: 0,
    });
  });
});

describe('fetchMessages / fetchOne', () => {
  it('returns parsed messages with ack (delete) and nack (return)', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [
        { MessageId: 'a', ReceiptHandle: 'ra', Body: '{"content":{"x":1},"meta":{}}' },
        { MessageId: 'b', ReceiptHandle: 'rb', Body: 'not json' },
      ],
    });
    sqsMock.on(DeleteMessageCommand).resolves({});
    sqsMock.on(ChangeMessageVisibilityCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const msgs = await sqs.fetchMessages('q', 2);
    assert.equal(sqsMock.commandCalls(ReceiveMessageCommand)[0].args[0].input.MaxNumberOfMessages, 2);
    assert.deepEqual(msgs[0].data, { content: { x: 1 }, meta: {} });
    assert.equal(msgs[0].id, 'a');
    assert.equal(msgs[0].handle, 'ra');
    assert.equal(msgs[1].data, 'not json');
    await msgs[0].ack();
    await msgs[1].nack();
    assert.equal(sqsMock.commandCalls(DeleteMessageCommand)[0].args[0].input.ReceiptHandle, 'ra');
    assert.equal(sqsMock.commandCalls(ChangeMessageVisibilityCommand)[0].args[0].input.ReceiptHandle, 'rb');
  });

  it('returns [] when the queue is empty, fetchOne returns undefined', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({});
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    assert.deepEqual(await sqs.fetchMessages('q'), []);
    assert.equal(await sqs.fetchOne('q'), undefined);
  });

  it('fetchOne asks for one message', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [{ MessageId: 'a', ReceiptHandle: 'ra', Body: '{}' }] });
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const msg = await sqs.fetchOne('q');
    assert.equal(msg.id, 'a');
    assert.equal(sqsMock.commandCalls(ReceiveMessageCommand)[0].args[0].input.MaxNumberOfMessages, 1);
  });
});

describe('log / success / error', () => {
  it('emit on the emitter with the service name', () => {
    const { sqs, events } = setup();
    sqs.log('l', { a: 1 });
    sqs.success('s');
    const err = new Error('e');
    sqs.error(err, { b: 2 });
    assert.deepEqual(events.log[0], { service: 'sqs', message: 'l', data: { a: 1 } });
    assert.deepEqual(events.success[0], { service: 'sqs', message: 's', data: undefined });
    assert.deepEqual(events.error[0], { service: 'sqs', data: { b: 2 }, err });
  });
});

describe('publishBatch result shape', () => {
  it('always has Successful and Failed arrays', async () => {
    sqsMock.on(SendMessageBatchCommand).resolves({ Successful: [{ Id: 'a' }] });
    const { sqs } = setup({ accountId: '1' });
    await sqs.init();
    const res = await sqs.publishBatch('q', [{}]);
    assert.deepEqual(res.Failed, []);
    assert.equal(res.Successful.length, 1);
  });
});
