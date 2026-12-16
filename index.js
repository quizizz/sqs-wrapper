'use strict';

// Entry point that works for every way consumers load this package:
//   require('@quizizz/sqs')              (0.1.x / 0.2.x style)
//   require('@quizizz/sqs').default      (0.3.x / 1.0.x style)
//   const { default: SQS } = require('@quizizz/sqs')
//   import SQS from '@quizizz/sqs'       (TypeScript, with or without esModuleInterop)
const SQS = require('./lib/index.js').default;

module.exports = SQS;
Object.defineProperty(module.exports, '__esModule', { value: true });
module.exports.default = SQS;
module.exports.SQS = SQS;
