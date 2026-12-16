import { SQSClient, SendMessageBatchCommandOutput, SendMessageCommandOutput, SendMessageBatchResultEntry, BatchResultErrorEntry } from "@aws-sdk/client-sqs";
import { Consumer } from "sqs-consumer";
import { EventEmitter } from "events";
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
export type SubscribeCallback = (message: SubscribeMessage, metadata: SubscribeMetadata) => void;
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
    private name;
    private emitter;
    private config;
    private client;
    private queues;
    private accountIdGiven;
    private lookupFailedAt;
    private lookups;
    constructor(name: string, emitter: EventEmitter, config?: SQSConfig);
    log(message: string, data?: Record<string, any>): void;
    success(message: string, data?: Record<string, any>): void;
    error(err: Error, data?: Record<string, any>): void;
    /** Builds the aws-sdk v3 client config, mapping the aws-sdk v2 options. */
    private clientConfig;
    /**
     * Creates the SQS client. No AWS call is made.
     *
     * @param {string} [region] - overrides the region from the constructor config
     * @param {string} [accountId] - overrides the account ID used to build queue URLs
     */
    init(region?: string, accountId?: string): Promise<SQS>;
    /** The underlying aws-sdk v3 SQSClient (after init). */
    getClient(): SQSClient;
    /**
     * Create a queue (or get the URL of the existing one). The queue URL AWS
     * returns is remembered and used for every later call on that queue.
     * @param  {String} name
     * @param  {Object} opts  queue attributes, e.g. { FifoQueue: 'true' }
     */
    createQueue(name: string, opts?: Record<string, any>): Promise<void>;
    /**
     * The queue URL for a queue name, without calling AWS: the URL known from
     * createQueue / an earlier lookup, else one built from region and accountId.
     */
    getQueueUrl(name: string): string;
    /**
     * The queue URL for a queue name. If the queue was not created through this
     * instance and no accountId was configured, asks AWS (GetQueueUrl, once per
     * queue) so the URL is in the account of the credentials in use, as the
     * pre-1.0 versions did with ListQueues. Falls back to getQueueUrl.
     */
    resolveQueueUrl(name: string): Promise<string>;
    private lookupQueueUrl;
    private send;
    /**
     * Publish on SQS. The message body is `{ content, meta }`.
     * @param  {string}  name
     * @param  {Object}  content
     * @param  {Object}  meta={}
     * @param  {Boolean} handle=true  [false: reject on error; true: emit it and resolve undefined]
     * @param  {Object}  [options={}]
     * @param  {Number}  [options.delay]  [in seconds]
     */
    publish(name: string, content: any, meta?: Record<string, any>, handle?: boolean, options?: Record<string, any>): Promise<SendMessageCommandOutput>;
    /**
     * Publish on SQS with `content`'s keys at the top level of the body:
     * `{ ...content, meta }` (as in the 1.0.2/1.0.3 tags).
     */
    publishFlattened(name: string, content: Record<string, any>, meta?: Record<string, any>, handle?: boolean, options?: Record<string, any>): Promise<SendMessageCommandOutput>;
    private sendOne;
    /**
     * Publish up to 10 messages in one SendMessageBatch call. Each body is
     * `{ content, meta }`. Entries SQS rejects are in the result's `Failed`
     * and are also emitted as an error.
     */
    publishBatch(name: string, contentList: any[], meta?: Record<string, any>, handle?: boolean, options?: Record<string, any>): Promise<PublishBatchOutput>;
    /**
     * Publish on a FIFO queue.
     * @param group  { name: MessageGroupId, id: MessageDeduplicationId }
     */
    publishFifo(name: string, content: any, meta?: Record<string, any>, group?: Record<string, any>, handle?: boolean): Promise<SendMessageCommandOutput>;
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
    subscribe(name: string, cb: SubscribeCallback, opts?: SubscribeOptions): Promise<Consumer & {
        readonly isRunning: boolean;
    }>;
    deleteMessage(name: string, messageId: any, handle: string): Promise<void>;
    returnMessage(name: string, messageId: any, handle: string): Promise<void>;
    /**
     * Receive up to `number` (max 10) messages without a consumer. Each one
     * has data, id, handle, queueAttributes, messageAttributes, and
     * ack() (delete) / nack() (make visible again).
     */
    fetchMessages(name: string, number?: number): Promise<FetchedMessage[]>;
    fetchOne(name: string): Promise<FetchedMessage | undefined>;
}
