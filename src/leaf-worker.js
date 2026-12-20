// The shared worker installs its message handler at module evaluation; XHRs are
// created only when messages run, after this extension policy is installed.
import { installNodeRpcRetry } from './node-rpc-retry.js';
import '../leaves/worker.js';
installNodeRpcRetry(globalThis);
