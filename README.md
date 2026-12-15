# @quizizz/sqs

A small wrapper around AWS SQS: publish, subscribe (long polling via
[sqs-consumer](https://github.com/bbc/sqs-consumer)), and fetch.

From v1.1.0 it uses the AWS SDK v3 (`@aws-sdk/client-sqs`) and sqs-consumer 15.
It does not pull in `aws-sdk` v2. Node >= 22.

```json
"@quizizz/sqs": "github:quizizz/sqs-wrapper#v1.1.0"
```

```js
const SQS = require('@quizizz/sqs');          // or require('@quizizz/sqs').default
// import SQS from '@quizizz/sqs';            // TypeScript

const sqs = new SQS('sqs', emitter, { region: 'us-east-1' });
await sqs.init();
await sqs.createQueue('my-queue');

await sqs.publish('my-queue', { api: 'doThing', request: {} });   // body: { content, meta }
await sqs.publishBatch('my-queue', [{ a: 1 }, { a: 2 }]);          // max 10 per call
await sqs.publishFifo('my.fifo', content, meta, { name: groupId, id: dedupId });
await sqs.publishFlattened('my-queue', { api: 'x' }, meta);        // body: { ...content, meta }

const consumer = await sqs.subscribe('my-queue', (msg, meta) => {
  // msg.data = parsed body; meta = { id, handle, queueAttributes, messageAttributes }
  doWork(msg.data).then(() => msg.ack(), (err) => msg.nack(err));
}, { maxInProgress: 10 });
consumer.stop();
```

The `emitter` gets `log`, `success` and `error` events: `{ service, message, data }`
or `{ service, data, err }`.

## Behaviour

- **ack / nack.** `ack()` deletes the message. `nack(err)` emits the error and
  leaves the message, so SQS delivers it again after the visibility timeout.
- **Queue URLs.** The URL that `createQueue` returns is used for that queue. For
  a queue that was not created through the instance:
  - if `accountId` was given (config or `init(region, accountId)`) or an
    endpoint is set, the URL is built from region and account, with no AWS call;
  - otherwise the library asks AWS once (`GetQueueUrl`) so the URL is in the
    account of the credentials in use. If that fails, it falls back to the built
    URL with the default account `399771530480`, emits one `error` for that
    queue, and retries the lookup at most once a minute (later failures are
    only logged).
  `getQueueUrl(name)` stays synchronous: it returns the known or built URL.
- **Errors on publish.** With `handle = true` (default) an error is emitted and
  the promise resolves to `undefined`, as in 0.x and 1.0.x (check for
  `MessageId` to know a send worked).
  With `handle = false` it is emitted and the promise rejects. Batch entries that
  SQS rejects are returned in `Failed` and also emitted as an error.
- **Config.** Anything in the config is passed to the v3 `SQSClient` (`region`,
  `endpoint`, `credentials`, `maxAttempts`, ...). The aws-sdk v2 keys
  `accessKeyId`/`secretAccessKey`/`sessionToken`, `maxRetries` and
  `httpOptions` (`agent`, `timeout`, `connectTimeout`) are mapped. The endpoint
  can also come from `AWS_ENDPOINT_URL_SQS` / `AWS_ENDPOINT_URL`.
- **subscribe options.** `maxInProgress` is the batch size (1-10, default 10).
  Every other key is passed to sqs-consumer (`visibilityTimeout`,
  `waitTimeSeconds`, `attributeNames`, `messageAttributeNames`,
  `handleMessageTimeout`, ...). The consumer it resolves with has `status` and,
  as in older versions, `isRunning`.

## Upgrading from older versions

| From | What changes for the caller |
| --- | --- |
| 0.1.x, 0.2.x | Nothing in the API. `init()` no longer calls `ListQueues`; queues not created through the instance are looked up with `GetQueueUrl` (IAM needs `sqs:GetQueueUrl`, which `sqs:*` covers). `fetchMessages` now returns the whole message (it returned only the metadata before). `aws-sdk` v2 is no longer installed as a peer: a service that imports `aws-sdk` itself must list it in its own dependencies. |
| 0.3.x | As above. `fetchMessages` items are flat objects (`{ data, id, handle, ..., ack, nack }`) instead of `[message, metadata]` pairs. `init(prefix)` is now `init(region, accountId)`; an argument that is not an AWS region (such as an old prefix) is ignored and logged. |
| 1.0.0, 1.0.0-aws-sdk-v3 | Nothing in the API. Without `accountId`, queue URLs now come from AWS instead of always pointing at account `399771530480`. |

A service that imports `sqs-consumer` itself must list its own version: this
library now brings sqs-consumer 15. Under sqs-consumer 15, a `handleMessage` that
returns nothing leaves the message in the queue (sqs-consumer 5 deleted it).

## Tests

```bash
npm test                       # tsc + mocked unit tests (aws-sdk-client-mock)
docker run --rm -p 9324:9324 softwaremill/elasticmq-native
SQS_E2E_ENDPOINT=http://localhost:9324 npm run test:e2e
```

`lib/` is committed because consumers install from git.
