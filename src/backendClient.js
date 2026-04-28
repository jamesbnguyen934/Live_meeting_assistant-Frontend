const DEFAULT_API_PORT = String(import.meta.env.VITE_API_PORT || '8765');
let activeApiBase = '';

function normalizeBaseUrl(value) {
  return (value || '').trim().replace(/\/+$/, '');
}

function getDerivedApiBase() {
  if (typeof window === 'undefined') {
    return `http://127.0.0.1:${DEFAULT_API_PORT}`;
  }

  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    return `${window.location.protocol}//${window.location.hostname}:${DEFAULT_API_PORT}`;
  }

  return `http://127.0.0.1:${DEFAULT_API_PORT}`;
}

export function getCandidateApiBases() {
  const candidates = [
    activeApiBase,
    normalizeBaseUrl(import.meta.env.VITE_API_BASE || ''),
    normalizeBaseUrl(getDerivedApiBase()),
    `http://127.0.0.1:${DEFAULT_API_PORT}`,
    `http://localhost:${DEFAULT_API_PORT}`,
  ].filter(Boolean);

  return [...new Set(candidates)];
}

export function getApiBase() {
  return normalizeBaseUrl(activeApiBase || import.meta.env.VITE_API_BASE || getDerivedApiBase());
}

export function buildApiUrl(path) {
  const base = getApiBase();
  return new URL(path, `${base}/`).toString();
}

export function buildWsUrl() {
  return buildWsUrlForBase(getApiBase());
}

export function buildWsUrlForBase(apiBase) {
  const url = new URL('/ws', `${apiBase}/`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export function buildAuthHeaders(existingHeaders = {}) {
  const headers = new Headers(existingHeaders);
  return headers;
}

export async function apiFetch(path, init = {}) {
  const headers = buildAuthHeaders(init.headers);
  let lastError;

  for (const base of getCandidateApiBases()) {
    try {
      const response = await fetch(new URL(path, `${base}/`).toString(), {
        ...init,
        headers,
      });
      if (response.status >= 500) {
        lastError = new Error(`Backend error (${response.status}) from ${base}`);
        continue;
      }
      activeApiBase = base;
      return response;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error('Unable to reach backend server.');
}

export async function resolveReachableApiBase() {
  const headers = buildAuthHeaders();
  let lastError;

  for (const base of getCandidateApiBases()) {
    try {
      const response = await fetch(new URL('/health', `${base}/`).toString(), { headers });
      if (!response.ok) {
        lastError = new Error(`Health check failed (${response.status}) for ${base}`);
        if (response.body && typeof response.body.cancel === 'function') {
          response.body.cancel().catch(() => {});
        }
        continue;
      }

      const data = await response.json().catch(() => ({}));
      if (!data?.ok) {
        lastError = new Error(`Invalid health response from ${base}`);
        continue;
      }

      activeApiBase = base;
      return base;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error('Unable to resolve backend server.');
}
