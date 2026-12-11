'use strict';

// End-to-end run against a local SQS-compatible server (ElasticMQ):
//   docker run --rm -p 9324:9324 softwaremill/elasticmq-native
//   SQS_E2E_ENDPOINT=http://localhost:9324 node --test test/e2e/
// Skipped when SQS_E2E_ENDPOINT is not set.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { GetQueueAttributesCommand } = require('@aws-sdk/client-sqs');
const SQS = require('../..');

const endpoint = process.env.SQS_E2E_ENDPOINT;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const run = `${Date.now()}`;

async function waitFor(fn, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await wait(100);
  }
  throw new Error('timed out waiting');
}

describe('local SQS end to end', { skip: !endpoint && 'SQS_E2E_ENDPOINT not set' }, () => {
  const emitter = new EventEmitter();
  const errors = [];
  emitter.on('error', (e) => errors.push(e));
  let sqs;
  const consumers = [];

  async function counts(name) {
    const res = await sqs.getClient().send(new GetQueueAttributesCommand({
      QueueUrl: sqs.getQueueUrl(name),
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }));
    return {
      visible: Number(res.Attributes.ApproximateNumberOfMessages),
      inFlight: Number(res.Attributes.ApproximateNumberOfMessagesNotVisible),
    };
  }

  before(async () => {
    sqs = new SQS('sqs', emitter, {
      endpoint,
      region: 'us-east-1',
      credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
    });
    await sqs.init();
  });

  after(() => consumers.forEach((c) => c.stop()));

  it('publish + subscribe/ack: processed once and deleted', async () => {
    const q = `ack-${run}`;
    await sqs.createQueue(q, { VisibilityTimeout: 2 });
    const got = [];
    consumers.push(await sqs.subscribe(q, (msg, meta) => {
      got.push({ data: msg.data, meta });
      msg.ack();
    }));
    await sqs.publish(q, { api: 'one' }, { trace: 1 }, false);
    await sqs.publishBatch(q, [{ api: 'two' }, { api: 'three' }], {}, false);
    await sqs.publishFlattened(q, { api: 'four' }, {}, false);
    await waitFor(() => got.length === 4);
    await waitFor(async () => {
      const c = await counts(q);
      return c.visible === 0 && c.inFlight === 0;
    });
    await wait(3000); // past the visibility timeout: nothing comes back
    assert.equal(got.length, 4);
    const apis = got.map((g) => g.data.api || g.data.content.api).sort();
    assert.deepEqual(apis, ['four', 'one', 'three', 'two']);
    assert.deepEqual(got.find((g) => g.data.content && g.data.content.api === 'one').data.meta, { trace: 1 });
  });

  it('nack: not deleted, delivered again after the visibility timeout', async () => {
    const q = `nack-${run}`;
    await sqs.createQueue(q, { VisibilityTimeout: 1 });
    let deliveries = 0;
    consumers.push(await sqs.subscribe(q, (msg) => {
      deliveries += 1;
      if (deliveries === 1) {
        msg.nack(new Error('first try fails'));
      } else {
        msg.ack();
      }
    }, { maxInProgress: 1 }));
    await sqs.publish(q, { api: 'retry' }, {}, false);
    await waitFor(() => deliveries === 2);
    await waitFor(async () => {
      const c = await counts(q);
      return c.visible === 0 && c.inFlight === 0;
    });
    assert.ok(errors.some((e) => /first try fails/.test(e.err.message)));
  });

  it('createQueue on an existing queue with other attributes uses it as is', async () => {
    const q = `attrs-${run}`;
    await sqs.createQueue(q, { VisibilityTimeout: 2 });
    const before = errors.length;
    await sqs.createQueue(q, { VisibilityTimeout: 7 });
    assert.equal(errors.length, before);
    await sqs.publish(q, { ok: 1 }, {}, false);
    const [msg] = await sqs.fetchMessages(q, 1);
    assert.deepEqual(msg.data.content, { ok: 1 });
    await msg.ack();
  });

  it('createQueue without FifoQueue on an existing FIFO queue uses it', async () => {
    const q = `existing-${run}.fifo`;
    await sqs.createQueue(q, { FifoQueue: 'true' });
    const before = errors.length;
    const other = new SQS('sqs2', emitter, {
      endpoint,
      region: 'us-east-1',
      credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
    });
    await other.init();
    await other.createQueue(q);
    assert.equal(errors.length, before);
    await other.publishFifo(q, { n: 1 }, {}, { name: 'g', id: `x-${run}` }, false);
    const [msg] = await other.fetchMessages(q, 1);
    assert.deepEqual(msg.data.content, { n: 1 });
    await msg.ack();
  });

  it('FIFO publish and fetchMessages/ack', async () => {
    const q = `fifo-${run}.fifo`;
    await sqs.createQueue(q, { FifoQueue: 'true', ContentBasedDeduplication: 'false' });
    await sqs.publishFifo(q, { n: 1 }, {}, { name: 'g1', id: `d1-${run}` }, false);
    await sqs.publishFifo(q, { n: 2 }, {}, { name: 'g1', id: `d2-${run}` }, false);
    const msgs = await sqs.fetchMessages(q, 10);
    assert.deepEqual(msgs.map((m) => m.data.content.n), [1, 2]);
    await Promise.all(msgs.map((m) => m.ack()));
    await waitFor(async () => {
      const c = await counts(q);
      return c.visible === 0 && c.inFlight === 0;
    });
  });
});
