// Always consume callback-scoped lastError before returning to Chrome.
export function uiRequest(runtime, method, params = {}) {
  return new Promise((resolve, reject) => {
    runtime.sendMessage({ scope: 'ui', method, params }, (resp) => {
      const error = runtime.lastError;
      if (error) return reject(new Error(error.message));
      if (resp && resp.ok) resolve(resp.result);
      else reject(new Error((resp && resp.error) || 'request failed'));
    });
  });
}

// A port can disconnect asynchronously before the service worker has a receiver.
export function keepPopupConnected(runtime) {
  try {
    const port = runtime.connect({ name: 'seq-ui' });
    port.onDisconnect.addListener(() => { void runtime.lastError; });
    return port;
  } catch { return null; }
}
