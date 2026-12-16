import {
  SQSClient,
  SQSClientConfig,
  CreateQueueCommand,
  GetQueueUrlCommand,
  SendMessageCommand,
  SendMessageBatchCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommandOutput,
  SendMessageRequest,
  SendMessageCommandOutput,
  SendMessageBatchRequest,
  SendMessageBatchResultEntry,
  BatchResultErrorEntry,
  Message,
} from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { Consumer } from "sqs-consumer";
import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { Agent } from "https";

/**
 * Same as `safely-parse-json@0.1.0` with default options: the parsed value,
 * or the input unchanged when it is not a JSON string.
 */
function safeJSON(text?: string): any {
  if (typeof text !== "string") {
    return text;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    return text;
  }
}

const DEFAULT_REGION = "us-east-1";
const DEFAULT_ACCOUNT_ID = "399771530480";
// e.g. us-east-1, ap-south-1, us-gov-west-1
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;
// How long a failed GetQueueUrl is not retried for that queue.
const LOOKUP_RETRY_MS = 60_000;

/**
 * Config keys that belong to this wrapper (or to aws-sdk v2) and are not
 * passed to the v3 SQSClient as they are.
 */
const WRAPPER_KEYS = [
  "accountId",
  "httpOptions",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
  "maxRetries",
  "sslEnabled",
  "apiVersion",
  "params",
  "paramValidation",
  "convertResponseTypes",
  "correctClockSkew",
  "computeChecksums",
];

export type SQSConfig = Record<string, any> & {
  region?: string;
  accountId?: string;
  endpoint?: string;
};

export type SubscribeMessage = {
  data: any;
  ack: (...args: any[]) => void;
  nack: (err?: Error) => void;
};

export type SubscribeMetadata = {
  id?: string;
  handle?: string;
  queueAttributes?: Record<string, string>;
  messageAttributes?: Record<string, any>;
};

export type SubscribeCallback = (
  message: SubscribeMessage,
  metadata: SubscribeMetadata
) => void;

export type SubscribeOptions = Record<string, any> & {
  /** Messages fetched (and handled concurrently) per poll, 1-10. Default 10. */
  maxInProgress?: number;
};

/** SendMessageBatch output with Successful and Failed always arrays (as in aws-sdk v2) on success. */
export type PublishBatchOutput = SendMessageBatchCommandOutput & {
  Successful: SendMessageBatchResultEntry[];
  Failed: BatchResultErrorEntry[];
};

export type FetchedMessage = {
  data: any;
  id?: string;
  handle?: string;
  queueAttributes?: Record<string, string>;
  messageAttributes?: Record<string, any>;
  ack: () => Promise<void>;
  nack: () => Promise<void>;
};

export default class SQS {
  private name: string;
  private emitter: EventEmitter;
  private config: SQSConfig;
  private client: SQSClient;
  private queues: Record<string, string>;
  private accountIdGiven: boolean;
  private lookupFailedAt: Record<string, number>;
  private lookups: Record<string, Promise<string>>;

  constructor(name: string, emitter: EventEmitter, config: SQSConfig = {}) {
    this.name = name;
    this.emitter = emitter;
    this.accountIdGiven = Boolean(config.accountId);
    this.config = Object.assign(
      {
        region: DEFAULT_REGION,
        accountId: DEFAULT_ACCOUNT_ID,
      },
      config
    );
    this.client = null;
    this.queues = {};
    this.lookupFailedAt = {};
    this.lookups = {};
  }

  log(message: string, data?: Record<string, any>) {
    this.emitter.emit("log", {
      service: this.name,
      message,
      data,
    });
  }

  success(message: string, data?: Record<string, any>) {
    this.emitter.emit("success", {
      service: this.name,
      message,
      data,
    });
  }

  error(err: Error, data?: Record<string, any>) {
    this.emitter.emit("error", {
      service: this.name,
      data,
      err,
    });
  }

  /** Builds the aws-sdk v3 client config, mapping the aws-sdk v2 options. */
  private clientConfig(): SQSClientConfig {
    const c = this.config;
    const out: Record<string, any> = {};
    Object.keys(c).forEach((key) => {
      if (!WRAPPER_KEYS.includes(key)) {
        out[key] = c[key];
      }
    });
    if (c.accessKeyId && c.secretAccessKey && !c.credentials) {
      out.credentials = {
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        ...(c.sessionToken && { sessionToken: c.sessionToken }),
      };
    }
    if (typeof c.maxRetries === "number" && out.maxAttempts === undefined) {
      out.maxAttempts = c.maxRetries + 1;
    }
    // without httpOptions the SDK's default handler (keep-alive) is used
    if (!out.requestHandler && c.httpOptions) {
      const http = c.httpOptions;
      out.requestHandler = new NodeHttpHandler({
        httpsAgent: http.agent || new Agent({ keepAlive: true }),
        ...(http.connectTimeout && { connectionTimeout: http.connectTimeout }),
        // without throwOnRequestTimeout the v3 handler only logs a warning
        ...(http.timeout && {
          requestTimeout: http.timeout,
          throwOnRequestTimeout: true,
        }),
      });
    }
    return out as SQSClientConfig;
  }

  /**
   * Creates the SQS client. No AWS call is made.
   *
   * @param {string} [region] - overrides the region from the constructor config
   * @param {string} [accountId] - overrides the account ID used to build queue URLs
   */
  async init(region?: string, accountId?: string): Promise<SQS> {
    try {
      const endpoint =
        this.config.endpoint ||
        process.env.AWS_ENDPOINT_URL_SQS ||
        process.env.AWS_ENDPOINT_URL;
      if (typeof accountId === "string" && accountId) {
        this.accountIdGiven = true;
      }
      if (typeof region === "string" && region && !REGION_PATTERN.test(region)) {
        // 0.3.x took init(queueNamePrefix); never treat that as a region.
        this.log(`Ignoring init argument "${region}": not an AWS region`, {
          argument: region,
        });
        region = undefined;
      }
      this.config = {
        ...this.config,
        ...(typeof region === "string" && region && { region }),
        ...(typeof accountId === "string" && accountId && { accountId }),
        ...(endpoint && { endpoint }),
      };
      this.client = new SQSClient(this.clientConfig());
      this.log(`Connected on SQS:${this.name}`, {
        region: this.config.region,
        // the default account is only a fallback for building URLs; don't log
        // it as if it were the account in use
        accountId: this.accountIdGiven ? this.config.accountId : undefined,
        endpoint: this.config.endpoint,
      });
      return this;
    } catch (err: any) {
      this.error(err, this.config);
      throw err;
    }
  }

  /** The underlying aws-sdk v3 SQSClient (after init). */
  getClient(): SQSClient {
    return this.client;
  }

  /**
   * Create a queue (or get the URL of the existing one). The queue URL AWS
   * returns is remembered and used for every later call on that queue.
   * @param  {String} name
   * @param  {Object} opts  queue attributes, e.g. { FifoQueue: 'true' }
   */
  async createQueue(
    name: string,
    opts: Record<string, any> = {}
  ): Promise<void> {
    const options: Record<string, string> = {};
    Object.keys(opts || {}).forEach((key) => {
      if (opts[key] !== undefined && opts[key] !== null) {
        options[key] = String(opts[key]);
      }
    });
    try {
      const command = new CreateQueueCommand({
        QueueName: name,
        Attributes: options,
      });
      const response = await this.client.send(command);
      const queueUrl = response.QueueUrl;
      if (queueUrl) {
        this.queues[name] = queueUrl;
      }
      const message = `Created queue ${name} => ${queueUrl}`;
      this.log(message, { name, queueUrl });
    } catch (err) {
      // CreateQueue can fail for a queue that already exists: other
      // attributes (QueueNameExists), or a FIFO name without FifoQueue
      // (InvalidParameterValue). 0.x never sent CreateQueue for a queue it had
      // listed, so for those callers this was never an error: if the queue
      // exists, use it as it is; otherwise report the CreateQueue error.
      let existingUrl: string | undefined;
      try {
        const existing = await this.client.send(
          new GetQueueUrlCommand({ QueueName: name })
        );
        existingUrl = existing.QueueUrl;
      } catch (lookupErr) {
        existingUrl = undefined;
      }
      if (existingUrl) {
        this.queues[name] = existingUrl;
        this.log(
          `Queue ${name} exists, using it as is (CreateQueue: ${err && err.name}) => ${existingUrl}`,
          { name, queueUrl: existingUrl, options, createError: err && err.message }
        );
        return;
      }
      this.error(err, { name, options });
      throw err;
    }
  }

  /**
   * The queue URL for a queue name, without calling AWS: the URL known from
   * createQueue / an earlier lookup, else one built from region and accountId.
   */
  getQueueUrl(name: string): string {
    if (this.queues[name]) {
      return this.queues[name];
    }
    if (this.config.endpoint) {
      return `${this.config.endpoint}/${this.config.accountId}/${name}`;
    }
    return `https://sqs.${this.config.region}.amazonaws.com/${this.config.accountId}/${name}`;
  }

  /**
   * The queue URL for a queue name. If the queue was not created through this
   * instance and no accountId was configured, asks AWS (GetQueueUrl, once per
   * queue) so the URL is in the account of the credentials in use, as the
   * pre-1.0 versions did with ListQueues. Falls back to getQueueUrl.
   */
  async resolveQueueUrl(name: string): Promise<string> {
    if (
      this.queues[name] ||
      this.accountIdGiven ||
      this.config.endpoint ||
      !this.client
    ) {
      return this.getQueueUrl(name);
    }
    const failedAt = this.lookupFailedAt[name];
    if (failedAt && Date.now() - failedAt < LOOKUP_RETRY_MS) {
      return this.getQueueUrl(name);
    }
    // calls made while a lookup is running share it
    if (!this.lookups[name]) {
      this.lookups[name] = this.lookupQueueUrl(name, Boolean(failedAt)).finally(
        () => {
          delete this.lookups[name];
        }
      );
    }
    return this.lookups[name];
  }

  private async lookupQueueUrl(
    name: string,
    failedBefore: boolean
  ): Promise<string> {
    try {
      const response = await this.client.send(
        new GetQueueUrlCommand({ QueueName: name })
      );
      if (response.QueueUrl) {
        this.queues[name] = response.QueueUrl;
        delete this.lookupFailedAt[name];
        return response.QueueUrl;
      }
    } catch (err) {
      this.lookupFailedAt[name] = Date.now();
      // Emit once per queue; later failures (retried at most once a minute)
      // are only logged, so a missing permission does not flood alerts.
      if (failedBefore) {
        this.log(`GetQueueUrl for ${name} failed again, using the built URL`, {
          queueName: name,
          error: err && err.message,
        });
      } else {
        this.error(err, { queueName: name, during: "GetQueueUrl" });
      }
    }
    return this.getQueueUrl(name);
  }

  private async send<T>(
    name: string,
    build: (queueUrl: string) => any,
    errorData: Record<string, any>,
    handle: boolean,
    fallback: T
  ): Promise<T> {
    try {
      const queueUrl = await this.resolveQueueUrl(name);
      return (await this.client.send(build(queueUrl))) as T;
    } catch (err) {
      this.error(err, { queueName: name, ...errorData, handle });
      if (handle === false) {
        throw err;
      }
      // the error is handled (emitted); resolve with the fallback
      return fallback;
    }
  }

  /**
   * Publish on SQS. The message body is `{ content, meta }`.
   * @param  {string}  name
   * @param  {Object}  content
   * @param  {Object}  meta={}
   * @param  {Boolean} handle=true  [false: reject on error; true: emit it and resolve undefined]
   * @param  {Object}  [options={}]
   * @param  {Number}  [options.delay]  [in seconds]
   */
  async publish(
    name: string,
    content: any,
    meta: Record<string, any> = {},
    handle: boolean = true,
    options: Record<string, any> = {}
  ): Promise<SendMessageCommandOutput> {
    return this.sendOne(name, { content, meta }, { content, meta }, handle, options);
  }

  /**
   * Publish on SQS with `content`'s keys at the top level of the body:
   * `{ ...content, meta }` (as in the 1.0.2/1.0.3 tags).
   */
  async publishFlattened(
    name: string,
    content: Record<string, any>,
    meta: Record<string, any> = {},
    handle: boolean = true,
    options: Record<string, any> = {}
  ): Promise<SendMessageCommandOutput> {
    return this.sendOne(name, { ...content, meta }, { content, meta }, handle, options);
  }

  private async sendOne(
    name: string,
    body: Record<string, any>,
    errorData: Record<string, any>,
    handle: boolean,
    options: Record<string, any> = {}
  ): Promise<SendMessageCommandOutput> {
    return this.send(
      name,
      (QueueUrl) => {
        const params: SendMessageRequest = {
          QueueUrl,
          MessageBody: JSON.stringify(body),
        };
        if (typeof (options || {}).delay === "number") {
          params.DelaySeconds = options.delay;
        }
        return new SendMessageCommand(params);
      },
      errorData,
      handle,
      // 0.x and 1.0.x resolved undefined when the error was handled
      undefined as unknown as SendMessageCommandOutput
    );
  }

  /**
   * Publish up to 10 messages in one SendMessageBatch call. Each body is
   * `{ content, meta }`. Entries SQS rejects are in the result's `Failed`
   * and are also emitted as an error.
   */
  async publishBatch(
    name: string,
    contentList: any[],
    meta: Record<string, any> = {},
    handle: boolean = true,
    options: Record<string, any> = {}
  ): Promise<PublishBatchOutput> {
    let DelaySeconds: number | undefined;
    if (typeof (options || {}).delay === "number") {
      DelaySeconds = options.delay;
    }
    const res = await this.send<PublishBatchOutput>(
      name,
      (QueueUrl) => {
        const params: SendMessageBatchRequest = {
          QueueUrl,
          Entries: contentList.map((content) => ({
            Id: randomUUID(),
            MessageBody: JSON.stringify({ content, meta }),
            DelaySeconds,
          })),
        };
        return new SendMessageBatchCommand(params);
      },
      { contentList, meta },
      handle,
      // 0.x and 1.0.x resolved undefined when the error was handled
      undefined as unknown as PublishBatchOutput
    );
    if (!res) {
      return res;
    }
    res.Successful = res.Successful || [];
    res.Failed = res.Failed || [];
    if (res.Failed.length > 0) {
      const err = new Error(
        `SendMessageBatch failed for ${res.Failed.length} of ${contentList.length} entries`
      );
      this.error(err, { queueName: name, failed: res.Failed, handle });
    }
    return res;
  }

  /**
   * Publish on a FIFO queue.
   * @param group  { name: MessageGroupId, id: MessageDeduplicationId }
   */
  async publishFifo(
    name: string,
    content: any,
    meta: Record<string, any> = {},
    group: Record<string, any> = {},
    handle: boolean = true
  ): Promise<SendMessageCommandOutput> {
    return this.send(
      name,
      (QueueUrl) =>
        new SendMessageCommand({
          QueueUrl,
          MessageBody: JSON.stringify({ content, meta }),
          MessageGroupId: group.name,
          MessageDeduplicationId: group.id,
        }),
      { content, meta },
      handle,
      // 0.x and 1.0.x resolved undefined when the error was handled
      undefined as unknown as SendMessageCommandOutput
    );
  }

  /**
   * Subscribe to a queue with long polling (sqs-consumer). Resolves with the
   * started sqs-consumer Consumer.
   *
   * `cb(message, metadata)`: call `message.ack()` once the message is handled,
   * and it is deleted from the queue; call `message.nack(err)` and it is not
   * deleted (SQS delivers it again after the visibility timeout). Until one is
   * called the message is in flight.
   *
   * opts.maxInProgress: messages per poll, 1-10 (default 10). Any other key in
   * opts is passed to sqs-consumer (e.g. visibilityTimeout, waitTimeSeconds,
   * attributeNames, messageAttributeNames, handleMessageTimeout).
   */
  async subscribe(
    name: string,
    cb: SubscribeCallback,
    opts: SubscribeOptions = {}
  ): Promise<Consumer & { readonly isRunning: boolean }> {
    const { maxInProgress, ...consumerOptions } = opts || {};
    const queueUrl = await this.resolveQueueUrl(name);
    const sub = Consumer.create({
      ...consumerOptions,
      queueUrl,
      handleMessage: (msg: Message) =>
        new Promise<Message>((resolve, reject) => {
          cb(
            {
              data: safeJSON(msg.Body),
              // resolve with the message itself: sqs-consumer deletes a
              // message only when the handler returns it
              ack: () => resolve(msg),
              nack: (err?: Error) => {
                reject(err || new Error("Unable to process message"));
              },
            },
            {
              id: msg.MessageId,
              handle: msg.ReceiptHandle,
              queueAttributes: msg.Attributes,
              messageAttributes: msg.MessageAttributes,
            }
          );
        }),
      batchSize: maxInProgress || 10,
      sqs: this.client,
    });

    // sqs-consumer < 7 had `consumer.isRunning`; keep it next to `status`
    if (!("isRunning" in sub)) {
      Object.defineProperty(sub, "isRunning", {
        get: () => sub.status.isRunning,
      });
    }

    sub.on("error", (err) => {
      this.error(err, { queueName: name });
    });
    sub.on("processing_error", (err) => {
      this.error(err, { queueName: name });
    });
    sub.on("timeout_error", (err) => {
      this.error(err, { queueName: name });
    });
    this.success(`Subscribed to ${queueUrl}`);
    sub.start();
    return sub as Consumer & { readonly isRunning: boolean };
  }

  async deleteMessage(
    name: string,
    messageId: any,
    handle: string
  ): Promise<void> {
    const queueUrl = await this.resolveQueueUrl(name);
    await this.client.send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: handle })
    );
  }

  async returnMessage(name: string, messageId: any, handle: string) {
    const queueUrl = await this.resolveQueueUrl(name);
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: handle,
        VisibilityTimeout: 0,
      })
    );
  }

  /**
   * Receive up to `number` (max 10) messages without a consumer. Each one
   * has data, id, handle, queueAttributes, messageAttributes, and
   * ack() (delete) / nack() (make visible again).
   */
  async fetchMessages(name: string, number = 10): Promise<FetchedMessage[]> {
    const queueUrl = await this.resolveQueueUrl(name);
    const res = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: number,
      })
    );
    const messages = res.Messages || [];
    return messages.map((msg) => ({
      data: safeJSON(msg.Body),
      id: msg.MessageId,
      handle: msg.ReceiptHandle,
      queueAttributes: msg.Attributes,
      messageAttributes: msg.MessageAttributes,
      ack: () => this.deleteMessage(name, msg.MessageId, msg.ReceiptHandle),
      nack: () => this.returnMessage(name, msg.MessageId, msg.ReceiptHandle),
    }));
  }

  async fetchOne(name: string): Promise<FetchedMessage | undefined> {
    const messages = await this.fetchMessages(name, 1);
    return messages[0];
  }
}
