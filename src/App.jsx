import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import {
  Eye, Square, ChevronUp, GripVertical, X,
  Home, Maximize2, Sparkles, Wand2, MessageSquare,
  RotateCcw, Send, Mic, ChevronRight, Copy, Play,
  Loader2, Camera, XCircle, StopCircle, ClipboardList, ShieldCheck,
  Save, Check, AlertCircle, Settings2, FileText, Cpu, BookOpen, Info,
} from 'lucide-react';
import mermaid from 'mermaid';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ProfileSelector from './components/ProfileSelector.jsx';
import { apiFetch, buildApiUrl, buildWsUrlForBase, getCandidateApiBases } from './backendClient.js';

mermaid.initialize({
  startOnLoad: false,
  theme: 'dark',
  securityLevel: 'loose',
  fontFamily: 'ui-monospace, monospace',
  flowchart: {
    htmlLabels: false,
  },
});

const ACTION_LABELS = {
  assist:       'Assist',
  what_to_say:  'What should I say?',
  follow_up:    'Follow-up questions',
  explain_more: 'Explain more',
  recap:        'Recap meeting',
  fact_check:   'Fact check',
  chat:         'Ask',
};

const SPOKEN_ACTIONS = new Set(['assist', 'what_to_say', 'explain_more', 'chat']);
const PAUSE_CUE_REGEX = /(\s\/\/\s|\s\/\s|\[\/\/\]|\[\/\])/g;

async function readJsonResponse(resp) {
  let data = {};
  try {
    data = await resp.json();
  } catch {
    data = {};
  }

  if (!resp.ok || data?.error) {
    const message = data?.error || `Request failed (${resp.status})`;
    throw new Error(message);
  }

  return data;
}

// ── useBackend hook ──────────────────────────────────────────────────────────
function useBackend() {
  const [connected, setConnected]     = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [transcript, setTranscript]   = useState({ finals: '', partial: '' });
  const [messages, setMessages]       = useState([]);       // [{id, role, text, spokenText?, action}]
  const [streaming, setStreaming]     = useState('');        // tokens accumulating
  const [isStreaming, setIsStreaming] = useState(false);
  const [audioStatus, setAudioStatus] = useState({ sys: false, mic: false });
  const [isPaused, setIsPaused]       = useState(false);
  const [profiles, setProfiles]       = useState([]);
  const [activeProfile, setActiveProfile] = useState('');

  const wsRef       = useRef(null);
  const streamRef   = useRef('');     // mirrors streaming without triggering re-renders
  const actionRef   = useRef('');
  const reconnTimer = useRef(null);
  const healthTimer = useRef(null);
  const transcriptTimer = useRef(null);
  const connectAttemptRef = useRef(0);

  const cleanSpokenText = useCallback((text) => {
    const normalized = (text || '')
      .replace(/\r\n/g, '\n')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\s*\[\/\/\]\s*/g, ' // ')
      .replace(/\s*\[\/\]\s*/g, ' / ')
      .replace(/(^|\s)\/\/(?=\s|$)/g, '$1// ')
      .replace(/(^|\s)\/(?=\s|$)/g, '$1/ ')
      .trim();
    if (!normalized) return '';

    const rawLines = normalized
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);

    const lines = rawLines
      .map((line, index) => {
        const nextLine = rawLines[index + 1] || '';
        const isLikelyHeading = (
          !/[.!?]$/.test(line) &&
          line.split(/\s+/).length <= 6 &&
          /^([-*•]\s+|\d+\.\s+)/.test(nextLine)
        );
        if (isLikelyHeading) return '';

        let cleaned = line
          .replace(/^#{1,6}\s+/, '')
          .replace(/^[-*•]\s+/, '')
          .replace(/^\d+\.\s+/, '')
          .replace(/^\*\*([^*]+)\*\*:\s*/g, '')
          .replace(/^\s*[A-Z][A-Za-z /&-]{1,30}:\s*/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
          .replace(/~~([^~\n]+)~~/g, '$1')
          .replace(/_([^_\n]+)_/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\s+/g, ' ')
          .trim();

        if (!cleaned) return '';
        if (!/[.!?]$/.test(cleaned) && cleaned.length > 24) {
          cleaned += '.';
        }
        return cleaned;
      })
      .filter(Boolean);

    return lines.join(' ').replace(/\s+/g, ' ').trim();
  }, []);

  const extractSpeakableResponse = useCallback((text, action) => {
    const raw = (text || '').trim();
    if (!raw) return '';
    if (!SPOKEN_ACTIONS.has(action)) return raw;

    const normalized = raw.replace(/\r\n/g, '\n');
    const sayMatches = [...normalized.matchAll(/(?:^|\n)Say:\s*([\s\S]*?)(?=\n[A-Z][^:\n]{0,40}:|\n(?:- |\* |\d+\.)|$)/g)];

    if (sayMatches.length) {
      const spoken = cleanSpokenText(sayMatches[sayMatches.length - 1][1]);
      return spoken || cleanSpokenText(raw);
    }

    if (/^Say:\s*/i.test(normalized)) {
      return cleanSpokenText(normalized.replace(/^Say:\s*/i, ''));
    }

    return cleanSpokenText(raw);
  }, [cleanSpokenText]);

  const extractDisplayResponse = useCallback((text, action) => {
    const raw = (text || '').trim();
    if (!raw) return '';
    if (!SPOKEN_ACTIONS.has(action)) return raw;

    const normalized = raw.replace(/\r\n/g, '\n');
    const sayMatches = [...normalized.matchAll(/(?:^|\n)Say:\s*([\s\S]*?)(?=\n[A-Z][^:\n]{0,40}:|\n(?:- |\* |\d+\.)|$)/g)];

    if (sayMatches.length) {
      return sayMatches[sayMatches.length - 1][1].trim() || raw;
    }

    if (/^Say:\s*/i.test(normalized)) {
      return normalized.replace(/^Say:\s*/i, '').trim();
    }

    return raw;
  }, [SPOKEN_ACTIONS]);

  // Keep at most 100 messages so the chat list never grows unbounded during
  // a long session.  Oldest entries are silently dropped once the cap is hit.
  const MAX_MESSAGES = 100;
  const appendMessage = useCallback((message) => {
    setMessages(prev => {
      const next = [...prev, { id: Date.now() + Math.random(), ...message }];
      return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
    });
  }, []);

  const requestJson = useCallback(async (path, { method = 'GET', payload } = {}) => {
    let resp;
    try {
      resp = await apiFetch(path, {
        method,
        headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to reach backend server.';
      setConnected(false);
      throw new Error(message);
    }

    return readJsonResponse(resp);
  }, []);

  const postJson = useCallback((path, payload) => {
    return requestJson(path, { method: 'POST', payload });
  }, [requestJson]);

  const deleteJson = useCallback((path) => {
    return requestJson(path, { method: 'DELETE' });
  }, [requestJson]);

  const loadProfiles = useCallback(async () => {
    try {
      const data = await requestJson('/profiles');
      setProfiles(data.profiles || []);
      setActiveProfile(data.active_profile || '');
      return data;
    } catch {
      return null;
    }
  }, [requestJson]);

  const connect = useCallback(() => {
    if (
      wsRef.current?.readyState === WebSocket.OPEN ||
      wsRef.current?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }

    const attemptId = ++connectAttemptRef.current;
    const candidates = getCandidateApiBases();

    const attemptCandidate = (index = 0) => {
      if (connectAttemptRef.current !== attemptId) return;

      if (index >= candidates.length) {
        setConnected(false);
        wsRef.current = null;
        setConnectionError('Unable to open backend WebSocket. Check the backend URL, allowed origins, and shared access token.');
        clearTimeout(reconnTimer.current);
        reconnTimer.current = setTimeout(connect, 3000);
        return;
      }

      const candidateBase = candidates[index];
      const ws = new WebSocket(buildWsUrlForBase(candidateBase));
      let opened = false;
      let settled = false;
      const connectTimeout = setTimeout(() => {
        if (opened || settled || connectAttemptRef.current !== attemptId) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore close races
        }
        attemptCandidate(index + 1);
      }, 2500);

      wsRef.current = ws;

      ws.onopen = () => {
        if (connectAttemptRef.current !== attemptId || wsRef.current !== ws) {
          try {
            ws.close();
          } catch {
            // ignore close races
          }
          return;
        }
        opened = true;
        settled = true;
        clearTimeout(connectTimeout);
        setConnected(true);
        setConnectionError('');
        clearTimeout(reconnTimer.current);
        loadProfiles().catch(() => {});
        try {
          ws.send(JSON.stringify({ type: 'hello' }));
        } catch {
          // ignore initial heartbeat failure
        }
      };

      ws.onmessage = (e) => {
        if (connectAttemptRef.current !== attemptId || wsRef.current !== ws) return;
        let evt;
        try { evt = JSON.parse(e.data); } catch { return; }

        switch (evt.type) {
          case 'transcript':
            setTranscript({ finals: evt.finals || '', partial: evt.partial || '' });
            break;

          case 'response_started':
            streamRef.current = '';
            actionRef.current = evt.action || '';
            setStreaming('');
            setIsStreaming(true);
            break;

          case 'token':
            streamRef.current += evt.text;
            setStreaming(extractDisplayResponse(streamRef.current, actionRef.current));
            break;

          case 'response_done': {
            const finalText = extractDisplayResponse(streamRef.current, actionRef.current);
            const spokenText = extractSpeakableResponse(streamRef.current, actionRef.current);
            streamRef.current = '';
            if (finalText) {
              setMessages(prev => {
                const next = [...prev, {
                  id: Date.now(),
                  role: 'assistant',
                  text: finalText,
                  spokenText,
                  action: actionRef.current,
                }];
                return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
              });
            }
            actionRef.current = '';
            setStreaming('');
            setIsStreaming(false);
            break;
          }

          case 'error':
            setMessages(prev => {
              const next = [...prev, { id: Date.now(), role: 'error', text: evt.message }];
              return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
            });
            setIsStreaming(false);
            break;

          case 'status':
            setAudioStatus(prev => ({
              sys: evt.sys_active !== undefined ? evt.sys_active : prev.sys,
              mic: evt.mic_active !== undefined ? evt.mic_active : prev.mic,
            }));
            break;

          case 'profile_switched':
            if (Object.prototype.hasOwnProperty.call(evt, 'profile')) {
              const nextProfile = evt.profile || '';
              setActiveProfile(nextProfile);
              loadProfiles().catch(() => {});
              if (nextProfile) {
                localStorage.setItem('lma-active-profile', nextProfile);
              } else {
                localStorage.removeItem('lma-active-profile');
              }
              setTranscript({ finals: '', partial: '' });
              setMessages([]);
              setStreaming('');
              setIsStreaming(false);
            }
            break;

          case 'ping':
            break;

          default:
            break;
        }
      };

      ws.onclose = (event) => {
        clearTimeout(connectTimeout);
        if (wsRef.current === ws) {
          setConnected(false);
          wsRef.current = null;
        }
        if (connectAttemptRef.current !== attemptId) return;
        if (!opened && !settled) {
          settled = true;
          attemptCandidate(index + 1);
          return;
        }
        if (!opened) {
          const reason = event?.reason?.trim();
          setConnectionError(
            reason
              ? `Backend WebSocket rejected by ${candidateBase}: ${reason}`
              : `Backend WebSocket failed for ${candidateBase}. Check the backend URL, allowed origins, and shared access token.`
          );
          return;
        }
        setConnectionError(`Backend WebSocket disconnected. Retrying ${candidateBase}...`);
        reconnTimer.current = setTimeout(connect, 3000);
      };

      ws.onerror = () => {
        if (connectAttemptRef.current !== attemptId) return;
        setConnectionError(`Backend WebSocket handshake failed for ${candidateBase}.`);
        if (opened) {
          ws.close();
          return;
        }
        clearTimeout(connectTimeout);
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore close races
        }
        attemptCandidate(index + 1);
      };
    };

    attemptCandidate(0);
  }, [loadProfiles, extractSpeakableResponse]);

  const reconnectBackend = useCallback(() => {
    connectAttemptRef.current += 1;
    clearTimeout(reconnTimer.current);
    wsRef.current?.close();
    wsRef.current = null;
    setConnected(false);
    setConnectionError('Reconnecting to backend...');
    connect();
    loadProfiles().catch(() => {});
  }, [connect, loadProfiles]);

  useEffect(() => {
    connect();
    loadProfiles().then((data) => {
      const storedProfile = localStorage.getItem('lma-active-profile');
      if (!data?.profiles?.length) {
        localStorage.removeItem('lma-active-profile');
        return;
      }
      if (!storedProfile || !data?.profiles?.some((p) => p.name === storedProfile)) return;
      if (data.active_profile !== storedProfile) {
        requestJson(`/profiles/${storedProfile}/switch`, { method: 'POST' }).catch(() => {});
      }
    });

    healthTimer.current = setInterval(async () => {
      try {
        await readJsonResponse(await apiFetch('/health'));
        if (
          wsRef.current?.readyState !== WebSocket.OPEN &&
          wsRef.current?.readyState !== WebSocket.CONNECTING
        ) {
          connect();
        }
      } catch {
        setConnected(false);
        setConnectionError(`Backend health check failed for ${buildApiUrl('/health')}.`);
      }
    }, 5000);

    // Fallback caption sync for environments where websocket transcript events
    // are delayed or intermittently dropped (packaged app + LAN).
    transcriptTimer.current = setInterval(async () => {
      if (!connected) return;
      try {
        const data = await requestJson('/transcript');
        if (!data) return;
        setTranscript(prev => {
          const finals = data.finals || '';
          const partial = data.partial || '';
          if (prev.finals === finals && prev.partial === partial) return prev;
          return { finals, partial };
        });
      } catch {
        // Ignore poll errors; websocket/health loop will handle reconnect state.
      }
    }, 1200);

    return () => {
      connectAttemptRef.current += 1;
      clearTimeout(reconnTimer.current);
      clearInterval(healthTimer.current);
      clearInterval(transcriptTimer.current);
      wsRef.current?.close();
    };
  }, [connect, connected, loadProfiles, requestJson]);

  const triggerAction = useCallback(async (action, manualContext = '', previousResponse = '') => {
    const label = ACTION_LABELS[action] || action;
    appendMessage({ role: 'user', text: label, action, kind: 'action' });

    try {
      await postJson(`/action/${action}`, {
        manual_context: manualContext,
        previous_response: previousResponse,
      });
    } catch (err) {
      appendMessage({
        role: 'error',
        text: err instanceof Error ? err.message : 'Action failed.',
      });
      setIsStreaming(false);
    }
  }, [appendMessage, postJson]);

  const sendChat = useCallback(async (message) => {
    if (!message.trim()) return;
    appendMessage({ role: 'user', text: message, action: 'chat', kind: 'chat' });
    try {
      await postJson('/chat', { message });
    } catch (err) {
      appendMessage({
        role: 'error',
        text: err instanceof Error ? err.message : 'Chat failed.',
      });
      setIsStreaming(false);
    }
  }, [appendMessage, postJson]);

  const resetTranscript = useCallback(async () => {
    setTranscript({ finals: '', partial: '' });
    setMessages([]);
    try {
      await postJson('/reset');
    } catch (err) {
      appendMessage({
        role: 'error',
        text: err instanceof Error ? err.message : 'Reset failed.',
      });
    }
  }, [appendMessage, postJson]);

  const toggleAudio = useCallback(async () => {
    const endpoint = isPaused ? '/audio/resume' : '/audio/pause';
    setIsPaused(p => !p);
    try {
      await postJson(endpoint);
    } catch (err) {
      setIsPaused(p => !p);
      appendMessage({
        role: 'error',
        text: err instanceof Error ? err.message : 'Audio toggle failed.',
      });
    }
  }, [appendMessage, isPaused, postJson]);

  const stopStreaming = useCallback(async () => {
    try {
      await postJson('/action/stop');
    } catch {
      // ignore — server might have already finished
    }
    // Immediately update UI; response_done from server will also fire
    setIsStreaming(false);
    if (streamRef.current) {
      const captured = extractDisplayResponse(streamRef.current, actionRef.current);
      const spokenCaptured = extractSpeakableResponse(streamRef.current, actionRef.current);
      streamRef.current = '';
      setMessages(prev => {
        const next = [...prev, {
          id: Date.now(),
          role: 'assistant',
          text: captured,
          spokenText: spokenCaptured,
          action: actionRef.current || 'stopped',
        }];
        return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
      });
      actionRef.current = '';
      setStreaming('');
    }
  }, [extractDisplayResponse, extractSpeakableResponse, postJson]);

  const createNewProfile = useCallback(async (name) => {
    const data = await postJson('/profiles', { name });
    setProfiles(data.profiles || []);
    if (data.profile?.name) {
      await postJson(`/profiles/${data.profile.name}/switch`);
      setActiveProfile(data.profile.name);
      localStorage.setItem('lma-active-profile', data.profile.name);
      setMessages([]);
      setTranscript({ finals: '', partial: '' });
    }
  }, [postJson]);

  const switchActiveProfile = useCallback(async (name) => {
    const data = await postJson(`/profiles/${name}/switch`);
    setProfiles(data.profiles || []);
    setActiveProfile(data.profile?.name || name);
    localStorage.setItem('lma-active-profile', data.profile?.name || name);
    setTranscript({ finals: '', partial: '' });
    setMessages([]);
    setStreaming('');
    setIsStreaming(false);
  }, [postJson]);

  const removeProfile = useCallback(async (name) => {
    const data = await deleteJson(`/profiles/${name}`);
    setProfiles(data.profiles || []);
    setActiveProfile(data.active_profile || '');
    setTranscript({ finals: '', partial: '' });
    setMessages([]);
    setStreaming('');
    setIsStreaming(false);
    if (data.active_profile) {
      localStorage.setItem('lma-active-profile', data.active_profile);
    } else {
      localStorage.removeItem('lma-active-profile');
    }
  }, [deleteJson]);

  return {
    connected, connectionError, transcript, messages, streaming, isStreaming,
    audioStatus, isPaused, profiles, activeProfile,
    triggerAction, sendChat, resetTranscript, toggleAudio, stopStreaming,
    createNewProfile, switchActiveProfile, removeProfile, loadProfiles, reconnectBackend,
  };
}


// ── Mermaid diagram renderer ─────────────────────────────────────────────────
function MermaidBlock({ code }) {
  const ref = useRef(null);
  const idRef = useRef(`mermaid-${Math.random().toString(36).slice(2)}`);

  useEffect(() => {
    let cancelled = false;

    async function renderDiagram() {
      const el = ref.current;
      const source = (code || '').trim();
      if (!el || !source) return;

      try {
        el.innerHTML = '';
        await mermaid.parse(source, { suppressErrors: false });
        const { svg } = await mermaid.render(idRef.current, source);
        if (cancelled || !ref.current) return;

        if (!svg || !svg.includes('<svg')) {
          throw new Error('Mermaid returned empty SVG');
        }

        ref.current.innerHTML = svg;
      } catch {
        if (cancelled || !ref.current) return;
        ref.current.innerHTML = '';
        const fallback = document.createElement('pre');
        fallback.className = 'bg-[#0d1117] border border-white/10 rounded-xl p-3 overflow-x-auto text-xs text-green-300 leading-relaxed whitespace-pre my-1.5';
        const codeEl = document.createElement('code');
        codeEl.textContent = source;
        fallback.appendChild(codeEl);
        ref.current.appendChild(fallback);
      }
    }

    renderDiagram();

    return () => {
      cancelled = true;
    };
  }, [code]);

  return (
    <div
      ref={ref}
      className="my-2 bg-white/5 rounded-xl p-3 overflow-x-auto text-sm"
    />
  );
}


function MarkdownText({ content }) {
  const decoratePauseCues = useCallback((node, keyPrefix = 'pause') => {
    if (typeof node === 'string') {
      const parts = node.split(PAUSE_CUE_REGEX);
      if (parts.length === 1) return node;
      return parts
        .filter(Boolean)
        .map((part, index) => {
          const trimmed = part.trim();
          if (trimmed === '/' || trimmed === '//' || trimmed === '[/]' || trimmed === '[//]') {
            const isLong = trimmed === '//' || trimmed === '[//]';
            return (
              <span
                key={`${keyPrefix}-${index}`}
                className={`mx-1 inline-flex select-none items-center rounded-full border px-1.5 py-0.5 align-middle text-[10px] font-semibold tracking-wide ${
                  isLong
                    ? 'border-violet-400/40 bg-violet-400/12 text-violet-200'
                    : 'border-cyan-400/35 bg-cyan-400/10 text-cyan-200'
                }`}
                title={isLong ? 'Stronger pause / end-of-thought beat' : 'Short natural pause'}
              >
                {isLong ? '//' : '/'}
              </span>
            );
          }
          return part;
        });
    }

    if (Array.isArray(node)) {
      return node.map((child, index) => decoratePauseCues(child, `${keyPrefix}-${index}`));
    }

    if (!React.isValidElement(node)) return node;
    if (!Object.prototype.hasOwnProperty.call(node.props || {}, 'children')) return node;
    if (node.type === 'code' || node.type === 'pre') return node;

    return React.cloneElement(
      node,
      { ...node.props, key: node.key ?? keyPrefix },
      decoratePauseCues(node.props.children, `${keyPrefix}-child`)
    );
  }, []);

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <p className="my-1 first:mt-0 last:mb-0">{decoratePauseCues(children, 'p')}</p>,
        ul: ({ children }) => <ul className="my-1 ml-4 list-disc space-y-0.5">{decoratePauseCues(children, 'ul')}</ul>,
        ol: ({ children }) => <ol className="my-1 ml-4 list-decimal space-y-0.5">{decoratePauseCues(children, 'ol')}</ol>,
        li: ({ children }) => <li className="pl-0.5 marker:text-gray-500">{decoratePauseCues(children, 'li')}</li>,
        strong: ({ children }) => <strong className="font-semibold text-amber-300">{children}</strong>,
        em: ({ children }) => <em className="not-italic font-medium text-sky-300">{children}</em>,
        del: ({ children }) => <span className="font-medium text-fuchsia-300">{children}</span>,
        a: ({ href, children }) => (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-blue-300 underline underline-offset-2"
          >
            {decoratePauseCues(children, 'a')}
          </a>
        ),
        blockquote: ({ children }) => (
          <blockquote className="my-1 border-l-2 border-blue-400/50 pl-3 text-gray-300">
            {decoratePauseCues(children, 'blockquote')}
          </blockquote>
        ),
        code: ({ inline, children }) => {
          if (!inline) return <code>{children}</code>;
          return (
            <code className="rounded bg-green-400/10 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-emerald-300">
              {children}
            </code>
          );
        },
      }}
    >
      {content}
    </ReactMarkdown>
  );
}


// ── Rich message renderer (markdown + code blocks + mermaid) ─────────────────
function RichMessage({ text }) {
  if (!text) return null;

  // Split on fenced code blocks: ```lang\n...\n```
  const parts = [];
  const fence = /```([\w+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;

  while ((m = fence.exec(text)) !== null) {
    if (m.index > last) {
      parts.push({ type: 'text', content: text.slice(last, m.index) });
    }
    const lang = m[1].toLowerCase();
    const code = m[2];
    if (lang === 'mermaid') {
      parts.push({ type: 'mermaid', content: code });
    } else {
      parts.push({ type: 'code', lang, content: code });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    parts.push({ type: 'text', content: text.slice(last) });
  }

  return (
    <div className="space-y-0.5">
      {parts.map((part, i) => {
        if (part.type === 'mermaid') {
          return <MermaidBlock key={i} code={part.content} />;
        }
        if (part.type === 'code') {
          return (
            <div key={i} className="relative">
              {part.lang && (
                <span className="absolute top-2 right-2 text-[10px] text-gray-500 uppercase select-none">
                  {part.lang}
                </span>
              )}
              <pre className="bg-[#0d1117] border border-white/10 rounded-xl p-3 overflow-x-auto text-xs text-green-300 leading-relaxed whitespace-pre my-1.5">
                <code>{part.content}</code>
              </pre>
            </div>
          );
        }
        return (
          <div key={i} className="leading-relaxed break-words">
            <MarkdownText content={part.content} />
          </div>
        );
      })}
    </div>
  );
}


function mergeLiveTranscript(finals, partial) {
  const lines = (finals || '').split('\n');

  let lastNonEmpty = '';
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim()) {
      lastNonEmpty = lines[i].trim();
      break;
    }
  }

  const liveLines = [];
  (partial || '').split(' | ').forEach((segment) => {
    let cleaned = segment.replaceAll('●', '').trim();
    if (!cleaned) return;

    if (cleaned.includes(':')) {
      const [speaker, ...rest] = cleaned.split(':');
      const text = rest.join(':').replace('[draft]', '').trim();
      cleaned = text ? `${speaker.trim()}: ${text}` : '';
    } else {
      cleaned = cleaned.replace('[draft]', '').trim();
    }

    if (!cleaned || cleaned === lastNonEmpty || liveLines.includes(cleaned)) return;
    liveLines.push(cleaned);
  });

  return [...lines, ...liveLines];
}

// ── Transcript display ───────────────────────────────────────────────────────
const TranscriptView = React.memo(function TranscriptView({ finals, partial, scrollContainerRef }) {
  const endRef = useRef(null);
  const scrollTimer = useRef(null);
  const transcriptLines = mergeLiveTranscript(finals, partial);

  useLayoutEffect(() => {
    // Debounce scroll so rapid partial-update bursts don't cause jank.
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => {
      const container = scrollContainerRef?.current;
      if (container) {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
      } else {
        endRef.current?.scrollIntoView({ behavior: 'smooth' });
      }
    }, 120);
    return () => clearTimeout(scrollTimer.current);
  }, [finals, partial, scrollContainerRef]);

  if (!transcriptLines.some(line => line.trim())) {
    return (
      <div className="text-gray-500 text-sm flex items-start gap-2 py-2">
        <Mic size={16} className="mt-0.5 shrink-0" />
        <ChevronRight size={16} className="mt-0.5 shrink-0" />
        <p>Start speaking to see real-time transcriptions...</p>
      </div>
    );
  }

  return (
    <div className="text-sm space-y-1">
      {transcriptLines.map((line, i) => {
        if (!line.trim()) return <div key={i} className="h-2" />;
        const isClient = line.startsWith('Client:');
        const isMe     = line.startsWith('Me:');
        return (
          <div key={i} className={`${isClient ? 'text-blue-300' : isMe ? 'text-green-300' : 'text-gray-300'}`}>
            {line}
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
});


// ── Animated typing dots ─────────────────────────────────────────────────────
function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1 px-1">
      {[0, 1, 2].map(i => (
        <span
          key={i}
          className="block w-1.5 h-1.5 rounded-full bg-gray-400"
          style={{ animation: `pulse 1.2s ease-in-out ${i * 0.2}s infinite` }}
        />
      ))}
    </span>
  );
}


// ── Chat message renderer ────────────────────────────────────────────────────
function ChatView({ messages, streaming, isStreaming, onStop, scrollContainerRef }) {
  const endRef = useRef(null);
  const copyResetTimerRef = useRef(null);
  const [copiedMessageId, setCopiedMessageId] = useState(null);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const container = scrollContainerRef?.current;
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    } else {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, streaming, isStreaming, scrollContainerRef]);

  const copyMessage = useCallback((id, text) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedMessageId(id);
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => {
        setCopiedMessageId(current => (current === id ? null : current));
      }, 1500);
    }).catch(() => {});
  }, []);

  if (!messages.length && !isStreaming) {
    return (
      <div className="flex flex-col gap-3 h-full items-center justify-center text-center px-6">
        <Sparkles size={24} className="text-gray-500" />
        <p className="text-gray-500 text-sm">
          Click an action or press <kbd className="bg-white/10 border border-white/15 rounded px-1.5 py-0.5 text-[10px] font-mono text-gray-300">Ctrl+↵</kbd> to get instant help.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {messages.map(msg => {
        if (msg.role === 'user') {
          return (
            <div key={msg.id} className="self-end max-w-[82%] flex flex-col items-end gap-1">
              <div className="bg-[#1a56db] text-white px-3.5 py-2 rounded-2xl rounded-tr-sm text-sm shadow-md whitespace-pre-wrap leading-relaxed">
                {msg.text}
              </div>
              {msg.kind === 'action' && (
                <div className="text-[11px] text-gray-500">via action button</div>
              )}
            </div>
          );
        }
        if (msg.role === 'error') {
          return (
            <div key={msg.id} className="text-red-400 text-xs border border-red-800 rounded-lg px-3 py-2 bg-red-950/30">
              ⚠ {msg.text}
            </div>
          );
        }
        return (
          <div key={msg.id} className="self-start max-w-[92%] flex flex-col items-start gap-1">
            <div className="bg-white/10 border border-white/10 text-gray-100 px-3.5 py-2.5 rounded-2xl rounded-tl-sm text-sm leading-relaxed shadow-sm">
              <RichMessage text={msg.text} />
            </div>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => copyMessage(msg.id, msg.text)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-gray-500 hover:text-white hover:bg-white/8 transition"
                title="Copy response"
              >
                <Copy size={10} />
                {copiedMessageId === msg.id ? 'Copied' : 'Copy'}
              </button>
              {msg.spokenText && SPOKEN_ACTIONS.has(msg.action) && (
                <button
                  onClick={() => copyMessage(msg.id, msg.spokenText)}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-cyan-300/80 hover:text-cyan-100 hover:bg-cyan-400/10 transition"
                  title="Copy cleaned speak-ready version"
                >
                  <Copy size={10} />
                  {copiedMessageId === msg.id ? 'Copied' : 'Copy speech'}
                </button>
              )}
            </div>
          </div>
        );
      })}

      {isStreaming && (
        <div className="self-start max-w-[92%] flex flex-col items-start gap-1.5">
          <div className="bg-white/8 border border-white/10 text-gray-100 px-3.5 py-2.5 rounded-2xl rounded-tl-sm text-sm leading-relaxed shadow-sm min-w-[96px]">
            {streaming ? (
              <>
                <RichMessage text={streaming} />
                <span className="inline-block w-1.5 h-4 bg-blue-400/80 ml-0.5 animate-pulse rounded-sm align-middle" />
              </>
            ) : (
              <span className="inline-flex items-center gap-2 text-gray-400">
                <TypingDots /> Thinking…
              </span>
            )}
          </div>
          {/* Stop button */}
          <button
            onClick={onStop}
            className="flex items-center gap-1 text-[10px] text-gray-500 hover:text-red-400 transition-colors duration-150 px-1"
            title="Stop generating (Escape)"
          >
            <StopCircle size={10} /> Stop
          </button>
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}


// ── Standalone Settings page ──────────────────────────────────────────────────
// Rendered in a SEPARATE BrowserWindow (opened via gear icon in the overlay).
// Detects its context via window.location.hash === '#settings'.
// This keeps the overlay clean (Chat + Transcript only).

const SETTINGS_SECTIONS = [
  { id: 'profile',  label: 'Basic Info',       icon: FileText },
  { id: 'prompt',   label: 'Real-time Prompt', icon: Wand2 },
  { id: 'target',   label: 'Meeting Context',  icon: BookOpen },
  { id: 'behavior', label: 'Advanced Rules',   icon: Cpu },
];

function SettingsPage({ onCloseSettings }) {
  const EMPTY = {
    basic_info: '',
    resume: '',
    portfolio_url: '',
    github_url: '',
    real_time_prompt: '',
    target_role_company: '',
    interviewer_mode: 'auto',
    custom_instructions: '',
    tech_stack: '',
  };
  const [form, setForm]     = useState(EMPTY);
  const [section, setSection] = useState('profile');
  const [status, setStatus] = useState('idle'); // 'idle'|'loading'|'saving'|'saved'|'error'
  const [errMsg, setErrMsg] = useState('');
  const [profiles, setProfiles] = useState([]);
  const [activeProfile, setActiveProfile] = useState('');
  const [enrichment, setEnrichment] = useState({
    enabled: false,
    showProgress: false,
    status: { state: 'idle', stage: '', message: '', error: '', steps: [], sources_considered: 0, snapshots_captured: 0 },
  });
  /** Wall-clock ms: keep polling enrichment status until this time after a profile save (async pipeline lags HTTP response). */
  const [enrichmentWatchUntil, setEnrichmentWatchUntil] = useState(null);
  const enrichmentWatchUntilRef = useRef(null);
  const enrichmentPollRef = useRef(null);

  const setEnrichmentWatch = (ts) => {
    enrichmentWatchUntilRef.current = ts;
    setEnrichmentWatchUntil(ts);
  };

  const requestSettingsJson = useCallback(async (path, init = {}) => {
    const resp = await apiFetch(path, init);
    return readJsonResponse(resp);
  }, []);

  const loadEnrichmentStatus = useCallback(async () => {
    const data = await requestSettingsJson('/enrichment/status');
    const st = data.status || { state: 'idle', stage: '', message: '', error: '', steps: [] };
    setEnrichment({
      enabled: Boolean(data.enabled),
      showProgress: Boolean(data.show_progress),
      status: st,
    });
    if (st.state === 'complete' || st.state === 'failed' || st.state === 'stale') {
      setEnrichmentWatch(null);
    }
    return data;
  }, [requestSettingsJson]);

  const loadProfile = useCallback(() => {
    setStatus('loading');
    Promise.all([
      requestSettingsJson('/profile'),
      requestSettingsJson('/profiles'),
      requestSettingsJson('/enrichment/status').catch(() => ({
        enabled: false,
        show_progress: false,
        status: { state: 'idle', stage: '', message: '', error: '', steps: [] },
      })),
    ])
      .then(([data, profileData, enrichmentData]) => {
        setForm({
          basic_info:          data.basic_info          || '',
          resume:              data.resume              || '',
          portfolio_url:       data.portfolio_url       || '',
          github_url:          data.github_url          || '',
          real_time_prompt:    data.real_time_prompt    || '',
          target_role_company: data.target_role_company || data.company_info || '',
          interviewer_mode:    data.interviewer_mode    || 'auto',
          custom_instructions: data.custom_instructions || '',
          tech_stack:          data.tech_stack          || '',
        });
        setProfiles(profileData.profiles || []);
        setActiveProfile(profileData.active_profile || data.profile_name || '');
        setEnrichment({
          enabled: Boolean(enrichmentData.enabled),
          showProgress: Boolean(enrichmentData.show_progress),
          status: enrichmentData.status || { state: 'idle', stage: '', message: '', error: '', steps: [] },
        });
        setStatus('idle');
      })
      .catch(() => {
        setForm(EMPTY);
        setProfiles([]);
        setActiveProfile('');
        setEnrichment({
          enabled: false,
          showProgress: false,
          status: { state: 'idle', stage: '', message: '', error: '', steps: [] },
        });
        setStatus('idle');
      });
  }, [requestSettingsJson]);

  useEffect(() => {
    loadProfile();
  }, [loadProfile]);

  const set = field => e => setForm(prev => ({ ...prev, [field]: e.target.value }));

  const save = async () => {
    if (!activeProfile) {
      setErrMsg('Create or select a profile before saving.');
      setStatus('error');
      setTimeout(() => setStatus('idle'), 4000);
      return;
    }
    setStatus('saving');
    setErrMsg('');
    if (enrichment.enabled) {
      setEnrichmentWatch(Date.now() + 600000);
      setEnrichment((prev) => ({
        ...prev,
        status: {
          ...prev.status,
          state: 'running',
          stage: 'starting',
          message: 'Saving profile and starting enrichment…',
          error: '',
        },
      }));
    }
    try {
      const data = await requestSettingsJson('/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      if (data?.enrichment) {
        const incoming = data.enrichment.status || { state: 'idle', stage: '', message: '', error: '', steps: [] };
        setEnrichment({
          enabled: Boolean(data.enrichment.enabled),
          showProgress: Boolean(data.enrichment.show_progress),
          status: incoming,
        });
        if (data.enrichment.enabled) {
          setEnrichmentWatch(Date.now() + 600000);
          setTimeout(() => {
            loadEnrichmentStatus().catch(() => {});
          }, 250);
        }
      }
      setStatus('saved');
      setTimeout(() => setStatus('idle'), 3000);
    } catch (err) {
      setEnrichmentWatch(null);
      setErrMsg(err.message || 'Save failed.');
      setStatus('error');
      setTimeout(() => setStatus('idle'), 4000);
    }
  };

  useEffect(() => {
    const currentState = enrichment?.status?.state || 'idle';
    const watchActive = typeof enrichmentWatchUntil === 'number' && Date.now() < enrichmentWatchUntil;
    const shouldPoll =
      enrichment.enabled && (currentState === 'running' || watchActive);
    if (!shouldPoll) {
      if (enrichmentPollRef.current) {
        clearInterval(enrichmentPollRef.current);
        enrichmentPollRef.current = null;
      }
      return;
    }
    loadEnrichmentStatus().catch(() => {});
    enrichmentPollRef.current = setInterval(() => {
      const until = enrichmentWatchUntilRef.current;
      if (until != null && Date.now() >= until) {
        enrichmentWatchUntilRef.current = null;
        setEnrichmentWatchUntil(null);
      }
      loadEnrichmentStatus().catch(() => {});
    }, 1200);
    return () => {
      if (enrichmentPollRef.current) {
        clearInterval(enrichmentPollRef.current);
        enrichmentPollRef.current = null;
      }
    };
  }, [enrichment.enabled, enrichment?.status?.state, enrichmentWatchUntil, loadEnrichmentStatus]);

  const handleCreateProfile = async (name) => {
    try {
      const createData = await requestSettingsJson('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (createData?.profile?.name) {
        await requestSettingsJson(`/profiles/${createData.profile.name}/switch`, { method: 'POST' });
        localStorage.setItem('lma-active-profile', createData.profile.name);
      }
      loadProfile();
      return createData;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : 'Unable to create profile.');
    }
  };

  const handleSwitchProfile = async (name) => {
    try {
      const data = await requestSettingsJson(`/profiles/${name}/switch`, { method: 'POST' });
      if (name) {
        localStorage.setItem('lma-active-profile', name);
      } else {
        localStorage.removeItem('lma-active-profile');
      }
      loadProfile();
      return data;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : 'Unable to switch profile.');
    }
  };

  const handleDeleteProfile = async (name) => {
    try {
      const data = await requestSettingsJson(`/profiles/${name}`, { method: 'DELETE' });
      if (data?.active_profile) {
        localStorage.setItem('lma-active-profile', data.active_profile);
      } else {
        localStorage.removeItem('lma-active-profile');
      }
      loadProfile();
      return data;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : 'Unable to delete profile.');
    }
  };

  const fieldClass = "w-full bg-[#1a1a1d] border border-white/8 rounded-xl px-4 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-blue-500/50 transition resize-none leading-relaxed";
  const labelClass = "block text-sm font-medium text-gray-200 mb-1";
  const hintClass  = "text-xs text-gray-500 mt-1";

  const renderSection = () => {
    if (section === 'profile') return (
      <div className="flex flex-col gap-5">
        <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5">
          <label className={labelClass}>Basic Information</label>
          <p className={hintClass}>Short personal context the assistant should always know before answering. Think headline bio, seniority, strengths, and tone.</p>
          <div className="mt-2">
            <textarea rows={8} value={form.basic_info} onChange={set('basic_info')}
              placeholder={"e.g.\nSenior frontend engineer with 10+ years of experience.\nStrong in React, Next.js, TypeScript, and system design.\nPrefer concise spoken answers that sound natural in live interviews."}
              className={fieldClass} />
          </div>
        </div>
        <div>
          <label className={labelClass}>Resume / Background</label>
          <p className={hintClass}>Your experience, skills, and background. The AI uses this to answer questions on your behalf.</p>
          <div className="mt-2">
            <textarea rows={14} value={form.resume} onChange={set('resume')}
              placeholder={"Paste your full resume, or write a short professional bio describing your experience, skills, and key accomplishments…"}
              className={fieldClass} />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5">
            <label className={labelClass}>Portfolio URL</label>
            <p className={hintClass}>Optional. Used as a direct enrichment source when the profile is saved.</p>
            <div className="mt-2">
              <input
                type="text"
                value={form.portfolio_url}
                onChange={set('portfolio_url')}
                placeholder="https://your-portfolio.example"
                className={fieldClass}
              />
            </div>
          </div>
          <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5">
            <label className={labelClass}>GitHub URL</label>
            <p className={hintClass}>Optional. Used as another direct enrichment source for repos or profile context.</p>
            <div className="mt-2">
              <input
                type="text"
                value={form.github_url}
                onChange={set('github_url')}
                placeholder="https://github.com/your-name"
                className={fieldClass}
              />
            </div>
          </div>
        </div>
      </div>
    );

    if (section === 'prompt') return (
      <div className="flex flex-col gap-5">
        <div className="rounded-2xl border border-blue-500/20 bg-blue-500/[0.04] p-5">
          <label className={labelClass}>Real-time Prompt</label>
          <p className={hintClass}>Highest-priority behavior instructions. This is the Cluely-style field that tells the assistant exactly how to think and respond during the meeting.</p>
          <div className="mt-2">
            <textarea rows={12} value={form.real_time_prompt} onChange={set('real_time_prompt')}
              placeholder={"e.g.\nYou are my real-time interview thinking assistant.\nHelp me structure answers naturally like a senior engineer.\nDo not generate robotic full scripts. Keep responses sharp, practical, and spoken-friendly.\nAnchor answers in my background and highlight tradeoffs when discussing technical decisions."}
              className={fieldClass} />
          </div>
        </div>
      </div>
    );

    if (section === 'target') return (
      <div className="flex flex-col gap-5">
        <div>
          <label className={labelClass}>Meeting Context / Target Role</label>
          <p className={hintClass}>Company details, job description, or meeting notes. The AI uses this to tailor answers to the current conversation.</p>
          <div className="mt-2">
            <textarea rows={14} value={form.target_role_company} onChange={set('target_role_company')}
              placeholder={"Paste the full job posting, company website copy, or a description of the meeting you're preparing for…"}
              className={fieldClass} />
          </div>
        </div>
      </div>
    );

    if (section === 'behavior') return (
      <div className="flex flex-col gap-6">
        <div>
          <label className={labelClass}>Interviewer Mode</label>
          <p className={hintClass}>Choose <code>Auto</code> to switch per question, or lock the assistant to one interviewer style for this profile.</p>
          <div className="mt-2">
            <select
              value={form.interviewer_mode}
              onChange={set('interviewer_mode')}
              className={fieldClass}
            >
              <option value="auto">Auto detect every question</option>
              <option value="general">General interview</option>
              <option value="company_fit">Company fit / motivation</option>
              <option value="project_deep_dive">Project deep-dive</option>
              <option value="ownership_clarification">Ownership clarification</option>
              <option value="coding_explanation">Coding / technical explanation</option>
              <option value="behavioral_example">Behavioral example</option>
              <option value="recruiter_screen">Recruiter / screen</option>
            </select>
          </div>
          <p className={hintClass}>Auto is recommended. The backend now re-classifies each newest question and changes the mode automatically unless you override it here.</p>
        </div>
        <div>
          <label className={labelClass}>Additional Custom Instructions</label>
          <p className={hintClass}>Optional lower-priority rules that refine the real-time prompt with formatting, tone, or constraints.</p>
          <div className="mt-2">
            <textarea rows={6} value={form.custom_instructions} onChange={set('custom_instructions')}
              placeholder={`e.g.\n• "Keep every answer under 3 bullet points."\n• "Always structure behavioural answers using STAR format."\n• "Avoid jargon — speak plainly."`}
              className={fieldClass} />
          </div>
        </div>
        <div>
          <label className={labelClass}>Tech Stack / Language Preference</label>
          <p className={hintClass}>Which language or framework to use for code examples when no language is specified.</p>
          <div className="mt-2">
            <input type="text" value={form.tech_stack} onChange={set('tech_stack')}
              placeholder="e.g. TypeScript, React, Node.js, Python"
              className={fieldClass} />
          </div>
          <div className="flex items-start gap-2 mt-3 bg-blue-500/8 border border-blue-500/20 rounded-lg px-3 py-2">
            <Info size={13} className="text-blue-400 mt-0.5 shrink-0" />
            <p className="text-xs text-blue-300/80">
              Setting this to <strong>"TypeScript, React"</strong> means all code answers default to TypeScript/React
              — even when the interview question doesn't specify a language.
            </p>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="h-screen overflow-hidden bg-[#0e0e10] text-white flex flex-col font-sans">

      {/* ── Top bar ── */}
      <div className="flex items-center justify-between px-6 py-4 border-b border-white/8">
        <div className="flex items-center gap-3">
          {onCloseSettings && (
            <button
              onClick={onCloseSettings}
              className="px-3 py-1.5 rounded-lg border border-white/10 text-xs text-gray-300 hover:text-white hover:bg-white/5 transition"
            >
              Back
            </button>
          )}
          <div>
            <h1 className="text-base font-semibold">Mode Editor</h1>
            <p className="text-xs text-gray-500 mt-0.5">
              Configure what the assistant knows about this profile.
            </p>
          </div>
        </div>

        {/* Save button */}
        <div className="flex items-center gap-3">
          {status === 'saved' && (
            <span className="flex items-center gap-1.5 text-green-400 text-xs">
              <Check size={12} /> Saved
            </span>
          )}
          {status === 'error' && (
            <span className="flex items-center gap-1.5 text-red-400 text-xs">
              <AlertCircle size={12} /> {errMsg}
            </span>
          )}
          <button
            onClick={save}
            disabled={status === 'saving' || status === 'loading' || !activeProfile}
            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium px-4 py-2 rounded-lg transition"
          >
            {status === 'saving' ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {status === 'saving' ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {/* ── Body: sidebar + content ── */}
      <div className="flex flex-1 min-h-0">

        {/* Sidebar */}
        <div className="w-64 shrink-0 overflow-y-auto border-r border-white/8 py-4 px-3 flex flex-col gap-4">
          <div className="rounded-xl border border-white/8 bg-white/[0.03] p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-2">Profiles</div>
            <ProfileSelector
              profiles={profiles}
              activeProfile={activeProfile}
              onSwitch={handleSwitchProfile}
              onCreate={handleCreateProfile}
              onDelete={handleDeleteProfile}
              disabled={status === 'saving' || status === 'loading'}
            />
          </div>
          <div className="text-[11px] uppercase tracking-wide text-gray-500 px-2">Editor</div>
          {SETTINGS_SECTIONS.map(s => {
            const Icon = s.icon;
            return (
              <button
                key={s.id}
                onClick={() => setSection(s.id)}
                className={`flex items-center gap-2.5 w-full px-3 py-2 rounded-lg text-sm text-left transition ${
                  section === s.id
                    ? 'bg-white/10 text-white font-medium'
                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <Icon size={14} />
                {s.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-8 py-6">
          {status === 'loading' ? (
            <div className="flex items-center gap-2 text-gray-500 text-sm">
              <Loader2 size={16} className="animate-spin" /> Loading…
            </div>
          ) : !activeProfile ? (
            <div className="max-w-2xl rounded-2xl border border-white/8 bg-white/[0.03] p-6">
              <div className="text-2xl font-semibold text-white">No active profile</div>
              <div className="text-sm text-gray-400 mt-2">
                Create a profile from the sidebar to store background, prompt, and meeting context.
              </div>
            </div>
          ) : (
            <div className="max-w-4xl">
              <div className="mb-5">
                <div className="text-2xl font-semibold text-white">{activeProfile}</div>
                <div className="text-sm text-gray-500 mt-1">
                  Separate profile with its own basic info, prompt, and meeting context.
                </div>
              </div>
              {enrichment.enabled && (
                <div className="mb-5 rounded-2xl border border-white/8 bg-white/[0.03] p-5">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-sm font-medium text-white">Profile Enrichment</div>
                      <div className="text-xs text-gray-500 mt-1">
                        Resume extraction, source discovery, company research, screenshot analysis, and RAG rebuild.
                      </div>
                    </div>
                    <div className="text-xs text-gray-400">
                      {enrichment.showProgress
                        ? 'Stage updates + step history'
                        : 'Stage updates on · step history off (PROFILE_ENRICHMENT_SHOW_PROGRESS=false)'}
                    </div>
                  </div>
                  <div className="mt-4 flex items-center gap-2 text-sm">
                    {enrichment.status?.state === 'running' ? (
                      <>
                        <Loader2 size={14} className="animate-spin text-blue-400" />
                        <span className="text-blue-300">
                          {enrichment.status?.stage || 'running'}: {enrichment.status?.message || 'Working…'}
                        </span>
                      </>
                    ) : enrichment.status?.state === 'complete' ? (
                      <>
                        <Check size={14} className="text-green-400" />
                        <span className="text-green-300">
                          {enrichment.status?.message || 'Profile enrichment is ready.'}
                        </span>
                      </>
                    ) : enrichment.status?.state === 'failed' ? (
                      <>
                        <AlertCircle size={14} className="text-red-400" />
                        <span className="text-red-300">
                          {enrichment.status?.error || enrichment.status?.message || 'Profile enrichment failed.'}
                        </span>
                      </>
                    ) : (
                      <span className="text-gray-400">
                        {enrichment.status?.message || 'Save the profile to rebuild enrichment and indexing.'}
                      </span>
                    )}
                  </div>
                  {(enrichment.status?.sources_considered || enrichment.status?.snapshots_captured) ? (
                    <div className="mt-3 text-xs text-gray-500">
                      Sources: {enrichment.status?.sources_considered || 0} · Snapshots: {enrichment.status?.snapshots_captured || 0}
                    </div>
                  ) : null}
                  {enrichment.showProgress && Array.isArray(enrichment.status?.steps) && enrichment.status.steps.length > 0 && (
                    <div className="mt-4 flex flex-col gap-2">
                      {enrichment.status.steps.slice(-5).reverse().map((step, index) => (
                        <div key={`${step.stage}-${step.timestamp || index}`} className="flex items-start justify-between gap-3 rounded-lg border border-white/6 bg-black/20 px-3 py-2">
                          <div>
                            <div className="text-xs font-medium text-gray-200">{step.stage}</div>
                            <div className="text-xs text-gray-500 mt-1">{step.message || step.status}</div>
                          </div>
                          <div className="text-[11px] uppercase tracking-wide text-gray-500">{step.status}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {renderSection()}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}


// ── Main App ─────────────────────────────────────────────────────────────────
function getCurrentView() {
  if (typeof window === 'undefined') return 'overlay';
  return window.location.hash === '#settings' ? 'settings' : 'overlay';
}

export default function App() {
  const [view, setView] = useState(getCurrentView);

  useEffect(() => {
    const syncView = () => setView(getCurrentView());
    window.addEventListener('hashchange', syncView);
    return () => window.removeEventListener('hashchange', syncView);
  }, []);

  const openSettings = useCallback(() => {
    if (window.electronAPI?.openSettings) {
      window.electronAPI.openSettings();
      return;
    }
    window.location.hash = '#settings';
  }, []);

  const closeSettings = useCallback(() => {
    if (window.location.hash === '#settings') {
      window.location.hash = '';
    }
  }, []);

  if (view === 'settings') {
    return <SettingsPage onCloseSettings={window.electronAPI ? null : closeSettings} />;
  }

  return <OverlayApp onOpenSettings={openSettings} />;
}

function OverlayApp({ onOpenSettings }) {
  const isDesktopClient = Boolean(window.electronAPI);
  const [activeTab, setActiveTab] = useState('Chat');
  const [inputText, setInputText] = useState('');
  const [opacity, setOpacity] = useState(80);
  const [showOpacity, setShowOpacity] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [stealth, setStealth] = useState(false);
  const [screenshots, setScreenshots] = useState([]);   // [{ b64, thumb }, ...]
  const [capturing, setCapturing] = useState(false);
  const inputRef = useRef(null);
  const contentScrollRef = useRef(null);

  useEffect(() => {
    return window.electronAPI?.onStealthState?.(active => setStealth(active));
  }, []);

  const {
    connected, connectionError, transcript, messages, streaming, isStreaming,
    audioStatus, isPaused, profiles, activeProfile,
    triggerAction, sendChat, resetTranscript, toggleAudio, stopStreaming,
    createNewProfile, switchActiveProfile, removeProfile, reconnectBackend,
  } = useBackend();

  const connectionTitle = connected
    ? `Backend connected (${buildApiUrl('/health')})`
    : connectionError || 'Backend disconnected';

  // ── Screenshot helpers ────────────────────────────────────────────────────
  const captureScreen = useCallback(async ({ replaceExisting = false } = {}) => {
    if (capturing) return;
    setCapturing(true);
    try {
      const result = await window.electronAPI?.captureScreen?.();
      if (result?.image_b64) {
        if (replaceExisting) {
          await apiFetch('/screenshot', { method: 'DELETE' }).catch(() => {});
        }
        // Append to backend list immediately so it's ready for the next action.
        await apiFetch('/screenshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_b64: result.image_b64 }),
        });
        setScreenshots(prev => {
          const nextShot = {
            b64: result.image_b64,
            thumb: `data:image/png;base64,${result.image_b64}`,
          };
          return replaceExisting ? [nextShot] : [...prev, nextShot];
        });
      }
    } catch {
      // ignore — screenshot is optional
    } finally {
      setCapturing(false);
    }
  }, [capturing]);

  // Remove one screenshot by index — clears backend list then re-posts remaining.
  const removeScreenshot = useCallback(async (index) => {
    const next = screenshots.filter((_, i) => i !== index);
    setScreenshots(next);
    await apiFetch('/screenshot', { method: 'DELETE' }).catch(() => {});
    for (const s of next) {
      await apiFetch('/screenshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_b64: s.b64 }),
      }).catch(() => {});
    }
  }, [screenshots]);

  const clearAllScreenshots = useCallback(async () => {
    setScreenshots([]);
    await apiFetch('/screenshot', { method: 'DELETE' }).catch(() => {});
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed(prev => {
      const next = !prev;
      window.electronAPI?.setCollapsed?.(next);
      return next;
    });
  }, []);

  const handleSend = () => {
    if (!inputText.trim() || isStreaming) return;
    sendChat(inputText);
    setInputText('');
    // Screenshots consumed by /chat endpoint; clear local indicators.
    if (screenshots.length) setScreenshots([]);
  };

  const handleAction = useCallback((action, ...args) => {
    // Screenshots consumed server-side; clear the local indicators.
    if (screenshots.length) setScreenshots([]);
    triggerAction(action, ...args);
  }, [screenshots, triggerAction]);

  const handleAssist = useCallback(async () => {
    if (isStreaming || capturing) return;
    await captureScreen({ replaceExisting: true });
    handleAction('assist');
  }, [isStreaming, capturing, captureScreen, handleAction]);

  const scrollOverlayContent = useCallback((direction) => {
    const container = contentScrollRef.current;
    if (!container) return;

    const step = Math.max(160, Math.floor(container.clientHeight * 0.65));
    const top = direction === 'up' ? -step : step;
    container.scrollBy({ top, behavior: 'smooth' });
  }, []);

  // ── Keyboard shortcuts ────────────────────────────────────────────────────
  // In-window: Ctrl+Enter = Assist, Escape = stop streaming
  useEffect(() => {
    const handler = (e) => {
      if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !isStreaming) {
        e.preventDefault();
        handleAssist();
      }
      if (e.key === 'Escape' && isStreaming) {
        e.preventDefault();
        stopStreaming();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isStreaming, handleAssist, stopStreaming]);

  // Global stealth shortcuts — registered only while stealth mode is active
  useEffect(() => {
    const cleanups = [
      window.electronAPI?.onShortcut?.('assist', () => {
        if (!isStreaming) handleAssist();
      }),
      window.electronAPI?.onShortcut?.('capture', () => {
        if (!capturing) captureScreen();
      }),
      window.electronAPI?.onShortcut?.('scroll-up', () => {
        scrollOverlayContent('up');
      }),
      window.electronAPI?.onShortcut?.('scroll-down', () => {
        scrollOverlayContent('down');
      }),
    ].filter(Boolean);
    return () => cleanups.forEach(fn => fn());
  }, [isStreaming, capturing, captureScreen, handleAssist, scrollOverlayContent]);
  // ─────────────────────────────────────────────────────────────────────────

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const copyTranscript = () => {
    const text = mergeLiveTranscript(transcript.finals, transcript.partial).join('\n').trim();
    navigator.clipboard.writeText(text).catch(() => {});
  };

  const lastAssistantMsg = [...messages].reverse().find(m => m.role === 'assistant')?.text || '';

  const bgOpacity = (opacity / 100).toFixed(2);
  const panelBg    = `rgba(14,14,16,${bgOpacity})`;
  const pillBg     = `rgba(14,14,16,${bgOpacity})`;
  // On Windows, fully transparent pixels in a frameless Electron window can act
  // like click-through space. A near-invisible fill keeps "empty" overlay areas
  // from focusing the app behind the overlay while remaining visually hidden.
  const hitboxBg   = 'rgba(14,14,16,0.01)';

  return (
    // -webkit-app-region:drag on the outer wrapper lets the user drag the window
    // by clicking anywhere that isn't a button/input (toolbar bg, transparent gap).
    <div
      style={{ WebkitAppRegion: 'drag', background: hitboxBg }}
      className="flex flex-col items-stretch w-full h-screen p-2 gap-1 font-sans select-none"
    >

      {/* ── TOP TOOLBAR ── */}
      <div className="flex items-center justify-center gap-3 mb-2 w-full">

        {/* Main pill */}
        <div style={{ background: pillBg }} className="flex items-center backdrop-blur-md rounded-full px-3 py-1.5 shadow-lg border border-white/10 flex-1 max-w-fit">

          {/* Connection indicator */}
          <div
            className={`w-2 h-2 rounded-full mr-2 shrink-0 ${connected ? 'bg-green-400' : 'bg-red-500'}`}
            title={connectionTitle}
          />

          <button
            style={{ WebkitAppRegion: 'no-drag' }}
            onClick={reconnectBackend}
            className={`p-1.5 rounded-full transition ${
              connected
                ? 'text-gray-400 hover:text-white hover:bg-white/10'
                : 'text-yellow-300 hover:text-yellow-200 hover:bg-yellow-500/10'
            }`}
            title={connected ? 'Reconnect live WebSocket' : 'Reconnect backend live updates'}
          >
            <RotateCcw size={14} />
          </button>

          {isDesktopClient && (
            <button
              style={{ WebkitAppRegion: 'no-drag' }}
              onClick={() => window.electronAPI?.toggleStealth?.()}
              className={`p-1.5 rounded-full transition ${
                stealth
                  ? 'text-blue-400 bg-blue-500/20 hover:bg-blue-500/30'
                  : 'text-gray-300 hover:text-white hover:bg-white/10'
              }`}
              title={stealth
                ? 'Stealth ON — screen-share safe. Hotkeys: Ctrl+Shift+H hide/show, Up/Down scroll, Ctrl+Shift+Enter assist, S capture'
                : 'Stealth OFF — click to hide from screen share'}
            >
              <Eye size={18} />
            </button>
          )}

          {/* Audio controls */}
          <div style={{ WebkitAppRegion: 'no-drag' }} className="flex items-center bg-white/5 rounded-full mx-2 border border-white/10">
            <button
              onClick={toggleAudio}
              className={`p-1.5 rounded-l-full transition border-r border-[#1f1f22] ${
                isPaused
                  ? 'text-green-400 hover:text-green-300 hover:bg-white/10'
                  : 'text-red-400 hover:text-red-300 hover:bg-white/10'
              }`}
              title={isPaused ? 'Resume audio capture' : 'Stop audio capture'}
            >
              {isPaused ? <Play size={14} fill="currentColor" /> : <Square size={14} fill="currentColor" />}
            </button>
            <button
              onClick={resetTranscript}
              className="p-1.5 text-gray-300 hover:text-white hover:bg-white/10 rounded-r-full transition"
              title="Reset transcript"
            >
              <RotateCcw size={14} />
            </button>
          </div>

          {isDesktopClient && (
            <div style={{ WebkitAppRegion: 'no-drag' }} className="flex items-center gap-1 mr-1">
              {screenshots.map((s, i) => (
                <div key={i} className="relative flex items-center">
                  <img
                    src={s.thumb}
                    alt={`screenshot ${i + 1}`}
                    className="w-7 h-5 object-cover rounded border border-blue-400/60"
                    title={`Screenshot ${i + 1} — will be sent with next action`}
                  />
                  <button
                    onClick={() => removeScreenshot(i)}
                    className="absolute -top-1 -right-1 bg-[#0e0e10] rounded-full text-gray-400 hover:text-red-400 transition"
                    title="Discard this screenshot"
                  >
                    <XCircle size={11} />
                  </button>
                </div>
              ))}
              <button
                onClick={captureScreen}
                disabled={capturing}
                className={`p-1.5 hover:bg-white/10 rounded-full transition disabled:opacity-40 ${
                  screenshots.length ? 'text-blue-400 hover:text-blue-300' : 'text-gray-400 hover:text-white'
                }`}
                title={screenshots.length ? `${screenshots.length} screenshot(s) staged — click to add more` : 'Capture screen — sent with next action'}
              >
                {capturing ? <Loader2 size={14} className="animate-spin" /> : <Camera size={14} />}
              </button>
            </div>
          )}

          {/* Audio status dots */}
          <div className="flex items-center gap-1 mr-2">
            <span className={`text-[9px] font-bold ${audioStatus.sys ? 'text-blue-400' : 'text-gray-600'}`} title="System audio">SYS</span>
            <span className={`text-[9px] font-bold ${audioStatus.mic ? 'text-green-400' : 'text-gray-600'}`} title="Microphone">MIC</span>
          </div>

          <button
            style={{ WebkitAppRegion: 'no-drag' }}
            onClick={toggleCollapsed}
            className="p-1.5 text-gray-300 hover:text-white hover:bg-white/10 rounded-full transition"
            title={collapsed ? 'Expand' : 'Collapse'}
          >
            <ChevronUp size={18} style={{ transform: collapsed ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s' }} />
          </button>

          <div className="w-[1px] h-6 bg-gray-600 mx-1" />

          {/* Opacity control */}
          <div style={{ WebkitAppRegion: 'no-drag' }} className="relative flex items-center">
            <button
              onClick={() => setShowOpacity(p => !p)}
              className="p-1.5 text-gray-400 hover:text-white hover:bg-white/10 rounded-full transition text-[10px] font-bold w-7 h-7 flex items-center justify-center"
              title="Adjust opacity"
            >
              {opacity}%
            </button>
            {showOpacity && (
              <div
                style={{ background: 'rgba(14,14,16,0.95)', WebkitAppRegion: 'no-drag' }}
                className="absolute top-10 left-1/2 -translate-x-1/2 z-50 backdrop-blur-md border border-white/10 rounded-xl px-3 py-2 shadow-2xl flex flex-col items-center gap-1 w-32"
              >
                <span className="text-white text-xs font-medium">{opacity}% opacity</span>
                <input
                  type="range"
                  min={20}
                  max={100}
                  value={opacity}
                  onChange={e => setOpacity(Number(e.target.value))}
                  style={{ WebkitAppRegion: 'no-drag' }}
                  className="w-full accent-blue-500 cursor-pointer"
                />
                <div className="flex justify-between w-full text-gray-500 text-[9px]">
                  <span>20%</span><span>100%</span>
                </div>
              </div>
            )}
          </div>

          <div className="w-[1px] h-6 bg-gray-600 mx-1" />

          <div className="p-1 text-gray-400 cursor-move" title="Drag to move">
            <GripVertical size={18} />
          </div>
        </div>

        {/* Close button */}
        {window.electronAPI?.closeWindow && (
          <button
            style={{ WebkitAppRegion: 'no-drag', background: pillBg }}
            onClick={() => window.electronAPI?.closeWindow()}
            className="flex items-center justify-center w-9 h-9 backdrop-blur-md rounded-full shadow-lg border border-white/10 text-gray-300 hover:text-white hover:bg-red-600/90 transition shrink-0"
            title="Close"
          >
            <X size={18} />
          </button>
        )}
      </div>

      {/* ── MAIN WINDOW ── */}
      {/* no-drag so all interactions (scroll, click, input) work normally */}
      {!collapsed && <div style={{ WebkitAppRegion: 'no-drag', background: panelBg }} className="flex-1 min-h-0 backdrop-blur-md rounded-2xl shadow-2xl flex flex-col overflow-hidden border border-white/10">

        {/* Header tabs */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#4f4f52]/50">
          <div className="flex items-center gap-3">
            <Home size={18} className="text-gray-400 cursor-pointer hover:text-white transition" />

            <div className="flex items-center gap-1">
              {['Chat', 'Transcript'].map(tab => (
                <button
                  key={tab}
                  onClick={() => setActiveTab(tab)}
                  className={`px-4 py-1.5 rounded-full text-sm font-medium transition ${
                    activeTab === tab
                      ? 'bg-white/15 text-white shadow-inner'
                      : 'text-gray-400 hover:text-gray-200'
                  }`}
                >
                  {tab}
                </button>
              ))}

              {activeTab === 'Transcript' && (
                <button
                  onClick={copyTranscript}
                  className="flex items-center gap-1.5 px-3 py-1.5 ml-1 rounded-md border border-[#4f4f52] text-xs text-gray-300 hover:bg-white/10 transition"
                >
                  <Copy size={13} /> Copy All
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <ProfileSelector
              profiles={profiles}
              activeProfile={activeProfile}
              onSwitch={switchActiveProfile}
              onCreate={createNewProfile}
              onDelete={removeProfile}
              disabled={isStreaming}
              compact
            />
            {/* Connection status dot */}
            <div
              className={`w-2 h-2 rounded-full shrink-0 ${connected ? 'bg-green-400' : 'bg-red-500 animate-pulse'}`}
              title={connectionTitle}
            />
            {/* Settings gear — opens the dedicated profile/context window */}
            <button
              onClick={onOpenSettings}
              className="text-gray-400 hover:text-white transition p-1 rounded"
              title="Open Settings (profile, context, AI behaviour)"
            >
              <Settings2 size={15} />
            </button>
          </div>
        </div>

        {/* Content area */}
        <div ref={contentScrollRef} className="flex-1 min-h-0 px-4 py-3 overflow-y-auto">
          {activeTab === 'Transcript' ? (
            <TranscriptView
              finals={transcript.finals}
              partial={transcript.partial}
              scrollContainerRef={contentScrollRef}
            />
          ) : (
            <ChatView
              messages={messages}
              streaming={streaming}
              isStreaming={isStreaming}
              onStop={stopStreaming}
              scrollContainerRef={contentScrollRef}
            />
          )}
        </div>

        {/* ── FOOTER / INPUT (Chat tab only — hidden on Transcript and Profile) ── */}
        {activeTab === 'Chat' && (
          <div className="px-4 pb-4 pt-0">

            {/* Action chips — row 1: primary actions */}
            <div className="flex items-center gap-0 text-xs font-medium text-gray-400 mb-1.5 px-1 flex-wrap gap-y-1.5">
              <button
                onClick={handleAssist}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-white transition disabled:opacity-40 mr-3 group"
                title="Ctrl+Enter — captures a screenshot automatically"
              >
                <Sparkles size={13} className="text-blue-400 group-hover:text-blue-300" />
                Assist
                <kbd className="ml-0.5 bg-white/8 border border-white/10 rounded px-1 py-0.5 text-[9px] font-mono text-gray-500 group-hover:text-gray-300 transition hidden sm:inline">⌃↵</kbd>
              </button>
              <span className="w-1 h-1 rounded-full bg-gray-700 mr-3" />
              <button
                onClick={() => handleAction('what_to_say')}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-white transition disabled:opacity-40 mr-3"
              >
                <Wand2 size={13} /> What should I say?
              </button>
              <span className="w-1 h-1 rounded-full bg-gray-700 mr-3" />
              <button
                onClick={() => handleAction('follow_up')}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-white transition disabled:opacity-40 mr-3"
              >
                <MessageSquare size={13} /> Follow-up
              </button>
              <span className="w-1 h-1 rounded-full bg-gray-700 mr-3" />
              <button
                onClick={() => handleAction('explain_more', '', lastAssistantMsg)}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-white transition disabled:opacity-40"
              >
                <RotateCcw size={13} /> Explain more
              </button>
            </div>

            {/* Action chips — row 2: analysis actions */}
            <div className="flex items-center gap-0 text-xs font-medium text-gray-500 mb-3 px-1 flex-wrap gap-y-1.5">
              <button
                onClick={() => handleAction('recap')}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-amber-300 transition disabled:opacity-40 mr-3"
                title="Summarize the meeting so far"
              >
                <ClipboardList size={12} /> Recap
              </button>
              <span className="w-1 h-1 rounded-full bg-gray-700 mr-3" />
              <button
                onClick={() => handleAction('fact_check')}
                disabled={isStreaming}
                className="flex items-center gap-1.5 hover:text-green-300 transition disabled:opacity-40"
                title="Check factual claims in the transcript"
              >
                <ShieldCheck size={12} /> Fact check
              </button>
            </div>

            {/* Input box */}
            <div className="bg-white/5 border border-white/10 rounded-xl flex items-center px-3 py-2 shadow-inner focus-within:border-gray-400 transition-colors gap-2">
              <input
                ref={inputRef}
                type="text"
                value={inputText}
                onChange={e => setInputText(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask about your screen or conversation..."
                disabled={isStreaming}
                className="bg-transparent border-none outline-none text-sm text-white flex-1 placeholder-gray-500 disabled:opacity-50"
              />

              <div className="flex items-center gap-1 shrink-0">
                <span className="border border-[#4f4f52] text-gray-400 rounded-md px-1.5 text-xs py-0.5">↵</span>
                <span className="text-gray-500 text-xs">send</span>
              </div>

              <button
                onClick={handleSend}
                disabled={!inputText.trim() || isStreaming}
                className="bg-[#284db4] hover:bg-[#1a56db] disabled:opacity-40 disabled:cursor-not-allowed transition-colors rounded-full p-1.5 shrink-0 flex items-center justify-center text-white"
              >
                <Send size={13} fill="currentColor" className="ml-0.5" />
              </button>
            </div>


          </div>
        )}
      </div>}
    </div>
  );
}
