// Minimal chrome.* stub so storage-backed modules run under node --test.
const areas = { local: new Map(), session: new Map() };

function mkArea(map) {
  return {
    async get(key) {
      if (key == null) return structuredClone(Object.fromEntries(map.entries()));
      if (typeof key === 'string') return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {};
      const out = {};
      for (const k of key) if (map.has(k)) out[k] = structuredClone(map.get(k));
      return out;
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) map.set(k, structuredClone(v)); },
    async remove(key) { for (const k of [].concat(key)) map.delete(k); },
  };
}

globalThis.chrome = {
  storage: { local: mkArea(areas.local), session: mkArea(areas.session) },
  alarms: { async create() {}, onAlarm: { addListener() {} } },
  runtime: { id: 'test', getManifest: () => ({ version: '0.0.0-test' }) },
};

export function resetChromeStub() {
  areas.local.clear();
  areas.session.clear();
}
