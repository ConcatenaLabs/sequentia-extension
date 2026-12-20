// Extension worker transport policy. Unknown methods (including broadcasts) fail closed.
const READS = new Set(['getblockchaininfo', 'getnetworkinfo', 'getblockcount', 'getbestblockhash',
  'getblockhash', 'getblock', 'getblockheader', 'getrawtransaction', 'gettxout',
  'gettxoutproof', 'getmempoolentry', 'getrawmempool', 'getasset', 'getassetinfo']);
export const NETWORK_REFUSAL = 'Nothing was sent: the network did not answer just now. Try again in a moment.';
export function retryableRead(method, url, async, body) {
  if (method !== 'POST' || async !== false) return false;
  try {
    if (new URL(url).pathname !== '/node-rpc') return false;
    const request = JSON.parse(body);
    return !Array.isArray(request) && READS.has(request.method);
  } catch { return false; }
}
export function installNodeRpcRetry(scope, { now = () => performance.now(),
  pause = (ms) => { const end = performance.now() + ms; while (performance.now() < end) {} },
  log = (entry) => console.warn('[node-rpc]', entry) } = {}) {
  const Native = scope.XMLHttpRequest;
  scope.XMLHttpRequest = class extends Native {
    open(...args) { this.request = args; this.headers = []; return super.open(...args); }
    setRequestHeader(...args) { this.headers.push(args); return super.setRequestHeader(...args); }
    send(body) {
      const [method, url, async] = this.request || [];
      if (!retryableRead(method, url, async, body)) return super.send(body);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const start = now();
        try {
          super.send(body);
          if (this.status !== 0) return;
        } catch (error) {
          if (this.status !== 0) throw error;
        }
        log({ attempt, status: this.status, elapsedMs: Math.max(0, now() - start) });
        if (attempt === 2) throw new Error(NETWORK_REFUSAL);
        pause(75);
        super.open(...this.request);
        for (const args of this.headers) super.setRequestHeader(...args);
      }
    }
  };
}
