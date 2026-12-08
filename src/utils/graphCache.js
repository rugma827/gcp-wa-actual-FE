const CACHE_PREFIX = 'graph_cache_';
const INDEX_KEY    = 'graph_cache_index';
const MAX_ENTRIES  = 4;
const TTL_MS       = 24 * 60 * 60 * 1000;

function readIndex() {
  try { return JSON.parse(localStorage.getItem(INDEX_KEY) || '[]'); } catch { return []; }
}

function writeIndex(index) {
  try { localStorage.setItem(INDEX_KEY, JSON.stringify(index)); } catch {}
}

function cacheKey(clientId) {
  return `${CACHE_PREFIX}${clientId}`;
}

// Remove entries older than TTL from index and storage
function sweepStale(index) {
  const now = Date.now();
  return index.filter(id => {
    try {
      const raw = localStorage.getItem(cacheKey(id));
      if (!raw) return false;
      const { ts } = JSON.parse(raw);
      if (now - ts > TTL_MS) { localStorage.removeItem(cacheKey(id)); return false; }
      return true;
    } catch { return false; }
  });
}

export function getGraph(clientId) {
  try {
    const raw = localStorage.getItem(cacheKey(clientId));
    if (!raw) return null;
    const { ts, data } = JSON.parse(raw);
    if (Date.now() - ts > TTL_MS) { localStorage.removeItem(cacheKey(clientId)); return null; }
    return data;
  } catch { return null; }
}

export function setGraph(clientId, data) {
  try {
    let index = sweepStale(readIndex());

    // If already in index move to end (LRU), no eviction needed
    const existing = index.indexOf(clientId);
    if (existing !== -1) index.splice(existing, 1);

    // Evict oldest if at capacity
    if (index.length >= MAX_ENTRIES) {
      const evicted = index.shift();
      localStorage.removeItem(cacheKey(evicted));
    }

    localStorage.setItem(cacheKey(clientId), JSON.stringify({ ts: Date.now(), data }));
    index.push(clientId);
    writeIndex(index);
  } catch {}
}
