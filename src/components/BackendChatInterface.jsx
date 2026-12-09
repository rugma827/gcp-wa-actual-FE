import { useState, useEffect, useRef, useCallback, Component } from 'react';
import { Send, Sparkles, CheckCircle2, XCircle, ArrowUp, ArrowDown, Loader } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useAssist } from '../contexts/AssistContext';
import { useMeetingPrep } from '../contexts/MeetingPrepContext';
import { getApiUrl } from '../config/api';
import { getFirebaseToken, getSessionId } from '../utils/authCookies';
import SuggestedPrompts from './SuggestedPrompts';
import MarketResearchResult from './MarketResearchResult';
import RebalancingChatSummary from './RebalancingChatSummary';
import MeetingPrepChatSummary from './MeetingPrepChatSummary';
import AgentTrace from '../components/AgentTrace';
import SectionResult from '../components/SectionResult';

class SectionErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(e) { return { error: e }; }
  render() {
    if (this.state.error) return <div style={{ color: 'var(--error, #ef4444)', fontSize: '0.8rem', padding: '0.5rem' }}>Section render error: {this.state.error.message}</div>;
    return this.props.children;
  }
}

// ── Auth headers helper ───────────────────────────────────────────────────────
function _authHeaders() {
  const h = { 'Content-Type': 'application/json' };
  const token = getFirebaseToken();
  if (token) h['Authorization'] = `Bearer ${token}`;
  const sid = getSessionId();
  if (sid) h['X-Session-ID'] = sid;
  return h;
}

const BackendChatInterface = ({ onClose }) => {
  const { userId } = useAuth();

  // ── State ─────────────────────────────────────────────────────────────────
  const { messages, setMessages, activityRefreshKey, setActivityRefreshKey } = useAssist();
  const messagesStateRef = useRef([]);
  useEffect(() => { messagesStateRef.current = messages; }, [messages]);
  const { setResult: setMeetingResult } = useMeetingPrep();
  const [isLoading, setIsLoading] = useState(false);
  const isSubmittingRef = useRef(false);

  const messagesRef = useRef(null);
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  // ── Message helpers ───────────────────────────────────────────────────────
  const _addMsg = (msg) => setMessages(prev => [...prev, { id: crypto.randomUUID(), timestamp: Date.now(), ...msg }]);

  const _replaceMsg = (tempId, msg) =>
    setMessages(prev => prev.map(m => m.id === tempId ? { ...m, ...msg, id: tempId } : m));

  // ── SSE subscription for meeting prep progress ────────────────────────────
  const _subscribeProgress = useCallback((taskId, loadingId, onSuccess) => {
    const url = getApiUrl(`/assist/progress/${taskId}`);
    const token = getFirebaseToken();
    const sid = getSessionId();
    // EventSource doesn't support custom headers — use fetch with ReadableStream
    const ctrl = new AbortController();
    fetch(url, {
      headers: {
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...(sid ? { 'X-Session-ID': sid } : {}),
      },
      signal: ctrl.signal,
    }).then(async (res) => {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const part of parts) {
          const line = part.replace(/^data: /, '').trim();
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'result') {
              const result = ev.result;
              // result may be wrapped {type:'meeting_prep', data, meeting_id} OR raw MCP {status, data:{meeting_id, result:{...}}}
              const isMeetingWrapped = result?.type === 'meeting_prep' && result.data;
              const isMeetingRaw = (result?.status === 'ok' || result?.status === 'partial') && result?.data?.result?.client;
              if (isMeetingWrapped || isMeetingRaw) {
                const brief = isMeetingWrapped ? result.data : result.data.result;
                const mid = result.meeting_id || result.data?.meeting_id || '';
                const rawId = brief?.client?.clientId || brief?.client?.customerId || mid;
                const clientId = rawId.startsWith('direct_') ? rawId.slice(7) : rawId;
                if (clientId) setMeetingResult(clientId, brief);
                _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, isMeetingCard: true, meetingData: brief, meetingId: mid });
                onSuccess?.();
              } else if (result?.type === 'rebalance' && result.data) {
                _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, isRebalancing: true, rebalancingData: result.data, clientId: result.client_id, clientName: result.client_name });
                onSuccess?.();
              } else if (result?.type === 'error') {
                _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: result.message });
              }
              ctrl.abort();
              return;
            }
            if (ev.pct !== undefined) {
              setMessages(prev => prev.map(m =>
                m.id === loadingId
                  ? { ...m, isLoading: true, progressPct: Math.max(m.progressPct || 0, ev.pct), progressMsg: ev.message }
                  : m
              ));
            }
          } catch { /* ignore */ }
        }
      }
    }).catch(() => { /* aborted or network error */ });
    return ctrl;
  }, []);

  // ── Core send logic ───────────────────────────────────────────────────────
  const _send = useCallback(async (userText) => {
    if (!userText.trim()) return;

    _addMsg({ sender: 'user', text: userText });
    setIsLoading(true);

    // Send last 6 text turns as history — LLM uses this to fill missing params from follow-ups
    const history = messagesStateRef.current
      .filter(m => (m.sender === 'user' || m.sender === 'assistant') && m.text && !m.isRebalancing && !m.isMeetingCard && !m.researchData && !m.sections)
      .slice(-6)
      .map(m => ({ role: m.sender === 'user' ? 'user' : 'assistant', content: m.text || '' }));

    const loadingId = crypto.randomUUID();
    _addMsg({ id: loadingId, sender: 'assistant', isLoading: true, progressPct: 0, progressMsg: 'Thinking...' });

    try {
      const res = await fetch(getApiUrl('/assist/chat'), {
        method: 'POST',
        headers: _authHeaders(),
        body: JSON.stringify({
          message: userText,
          session_id: getSessionId() || 'default',
          conversation_history: history,
          user_id: userId || 'default',
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: err.detail || 'Something went wrong. Please try again.' });
        return;
      }

      const data = await res.json();
      const { intent, dispatch, reply, missing_params, result } = data;

      // Unknown intent — polite rejection
      if (intent === 'unknown') {
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: reply });
        return;
      }

      // Missing params — follow-up question
      if (!dispatch) {
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: reply });
        return;
      }

      // Handle result by type
      const r = result || {};

      if (r.type === 'error') {
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: r.message });
        return;
      }

      // Successful dispatch — refresh activity log quick links.
      // Pending types fire setActivityRefreshKey from SSE onSuccess instead.
      if (r.type !== 'meeting_prep_pending' && r.type !== 'rebalance_pending') setActivityRefreshKey(k => k + 1);

      if (r.type === 'no_rebalance') {
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: r.justification || r.verdict || 'No rebalance needed.' });
        return;
      }

      if (r.type === 'rebalance_confirm') {
        _replaceMsg(loadingId, {
          sender: 'assistant', isLoading: false,
          isRebalanceConfirm: true,
          confirmClientId: r.client_id,
          confirmClientName: r.client_name,
          confirmVerdict: r.verdict,
          confirmJustification: r.justification,
          confirmSignals: r.signals || [],
        });
        return;
      }

      if (r.type === 'rebalance_pending') {
        _subscribeProgress(r.task_id, loadingId, () => setActivityRefreshKey(k => k + 1));
        _replaceMsg(loadingId, {
          sender: 'assistant', isLoading: true, progressPct: 5,
          progressMsg: 'Preparing analysis...',
          progressVerdict: r.verdict || null,
        });
        return;
      }

      if (r.type === 'meeting_prep') {
        const rawId = r.data?.client?.clientId || r.data?.client?.customerId || r.meeting_id || '';
        const clientId = rawId.startsWith('direct_') ? rawId.slice(7) : rawId;
        if (clientId) setMeetingResult(clientId, r.data);
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, isMeetingCard: true, meetingData: r.data, meetingId: r.meeting_id || '' });
        setActivityRefreshKey(k => k + 1);
        return;
      }

      if (r.type === 'meeting_prep_pending') {
        _subscribeProgress(r.task_id, loadingId, () => setActivityRefreshKey(k => k + 1));
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: true, progressPct: 10, progressMsg: 'Preparing meeting brief...' });
        return;
      }

      if (r.type === 'research') {
        setActivityRefreshKey(k => k + 1);
        _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, researchData: r.data });
        return;
      }

      if (r.type === 'report') {
        setActivityRefreshKey(k => k + 1);
        // r.data is always the orchestrator response directly
        // full report:    { type: 'complete', sections: [...] }
        // single section: { type: 'result',   section, data: {...} }
        const orchestratorResp = r.data;
        if (orchestratorResp?.sections?.length) {
          const outputSec = orchestratorResp.sections.find(s => s.section === 'output');
          const pdfPath = outputSec?.data?.pdf_path || null;
          const pdfFilename = pdfPath ? pdfPath.split(/[\/\\]/).pop() : null;
          _replaceMsg(loadingId, {
            sender: 'assistant', isLoading: false,
            sections: orchestratorResp.sections,
            clientName: data.params?.client_name,
            pdfFilename,
          });
        } else if (orchestratorResp?.type === 'result' && orchestratorResp?.data) {
          _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, sections: [{ section: orchestratorResp.section, title: orchestratorResp.message, data: orchestratorResp.data }] });
        } else {
          _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: orchestratorResp?.message || 'Report generated.' });
        }
        return;
      }

      // Fallback — show raw reply if present
      _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: reply || 'Done.' });

    } catch (err) {
      console.error('[ASSIST] Chat failed:', err);
      _replaceMsg(loadingId, { sender: 'assistant', isLoading: false, text: 'Connection error. Please try again.' });
    } finally {
      setIsLoading(false);
    }
  }, [userId, _subscribeProgress]);

  // ── Rebalance confirm (borderline ask) ──────────────────────────────────
  const handleRebalanceConfirm = useCallback(async (msg) => {
    // Update the confirm bubble in-place to a loading state, keep its id
    const bubbleId = msg.id;
    setMessages(prev => prev.map(m =>
      m.id === bubbleId
        ? { ...m, isRebalanceConfirm: false, isLoading: true, progressPct: 10, progressMsg: 'Starting rebalance...' }
        : m
    ));
    try {
      const res = await fetch(getApiUrl('/assist/rebalance/confirm'), {
        method: 'POST',
        headers: _authHeaders(),
        body: JSON.stringify({ client_id: msg.confirmClientId, client_name: msg.confirmClientName, user_id: userId || 'default' }),
      });
      const data = await res.json();
      const r = data?.result || {};
      if (r.type === 'rebalance_pending') {
        _subscribeProgress(r.task_id, bubbleId, () => setActivityRefreshKey(k => k + 1));
      } else if (r.type === 'error') {
        setMessages(prev => prev.map(m =>
          m.id === bubbleId ? { ...m, isLoading: false, text: r.message } : m
        ));
      }
    } catch {
      setMessages(prev => prev.map(m =>
        m.id === bubbleId ? { ...m, isLoading: false, text: 'Connection error. Please try again.' } : m
      ));
    }
  }, [userId, _subscribeProgress]);

  // ── Form submit ───────────────────────────────────────────────────────────
  const handleSubmit = (e) => {
    e.preventDefault();
    const input = e.target.elements.chatInput.value.trim();
    if (!input || isLoading || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    e.target.reset();
    _send(input).finally(() => { isSubmittingRef.current = false; });
  };

  // ── Suggested prompt click ────────────────────────────────────────────────
  const handleSuggestedPromptClick = useCallback((prompt) => {
    const text = typeof prompt === 'string' ? prompt : prompt.query || prompt.summary || '';
    if (text) _send(text);
  }, [_send]);

  // ── Scroll helpers ────────────────────────────────────────────────────────
  const handleMessagesScroll = useCallback(() => {
    const el = messagesRef.current;
    if (!el) return;
    setShowScrollTop(el.scrollTop > 100);
    setShowScrollBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 100);
  }, []);

  const scrollToBottom = useCallback(() =>
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight, behavior: 'smooth' }), []);
  const scrollToTop = () => messagesRef.current?.scrollTo({ top: 0, behavior: 'smooth' });

  useEffect(() => { if (messages.length > 0) scrollToBottom(); }, [messages.length, scrollToBottom]);

  // ── Markdown renderer (kept from original) ────────────────────────────────
  const parseMarkdownTable = (lines, startIdx) => {
    const tableLines = [];
    let i = startIdx;
    while (i < lines.length && (lines[i].includes('|') || lines[i].trim() === '')) {
      if (lines[i].includes('|')) tableLines.push(lines[i]);
      i++;
    }
    if (tableLines.length < 2) return null;
    const headers = tableLines[0].split('|').map(h => h.trim()).filter(h => h);
    const rows = tableLines.slice(2).map(row => row.split('|').map(cell => cell.trim()).filter(cell => cell !== ''));
    return { headers, rows, endIdx: i };
  };

  const formatMessageWithIcons = (text) => {
    if (!text) return null;
    const hasCompletionItems = /[✅❌]/.test(text);
    if (hasCompletionItems) {
      const lines = text.split('\n');
      let headerText = '';
      const completionItems = [];
      lines.forEach((line, idx) => {
        const t = line.trim();
        if (!t) return;
        if (t.startsWith('✅')) {
          completionItems.push(<div key={`c-${idx}`} className="completion-item success"><CheckCircle2 size={18} strokeWidth={2} /><span>{t.replace('✅', '').trim()}</span></div>);
        } else if (t.startsWith('❌')) {
          completionItems.push(<div key={`e-${idx}`} className="completion-item error"><XCircle size={18} strokeWidth={2} /><span>{t.replace('❌', '').trim()}</span></div>);
        } else if (completionItems.length === 0) {
          headerText += (headerText ? ' ' : '') + t;
        }
      });
      return (<>{headerText && <p className="completion-header">{headerText}</p>}{completionItems.length > 0 && <div className="completion-list">{completionItems}</div>}</>);
    }

    const lines = text.split('\n');
    const elements = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const t = line.trim();
      if (!t) { i++; continue; }
      if (t.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|')) {
        const tableData = parseMarkdownTable(lines, i);
        if (tableData) {
          elements.push(
            <div key={`tbl-${i}`} className="research-table-wrapper">
              <table className="research-table">
                <thead><tr>{tableData.headers.map((h, idx) => <th key={idx} dangerouslySetInnerHTML={{ __html: h.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') }} />)}</tr></thead>
                <tbody>{tableData.rows.map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci} dangerouslySetInnerHTML={{ __html: cell.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>') }} />)}</tr>)}</tbody>
              </table>
            </div>
          );
          i = tableData.endIdx;
          continue;
        }
      }
      if (t === '---') elements.push(<hr key={`hr-${i}`} className="research-divider" />);
      else if (t.startsWith('# ')) elements.push(<h1 key={i} className="research-h1">{t.substring(2)}</h1>);
      else if (t.startsWith('## ')) elements.push(<h2 key={i} className="research-h2">{t.substring(3)}</h2>);
      else if (t.startsWith('### ')) elements.push(<h3 key={i} className="research-h3">{t.substring(4)}</h3>);
      else if (t.startsWith('#### ')) elements.push(<h4 key={i} className="research-h4">{t.substring(5)}</h4>);
      else if (t.startsWith('- ') || t.startsWith('* ')) elements.push(<li key={i} className="research-li" dangerouslySetInnerHTML={{ __html: t.substring(2).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') }} />);
      else elements.push(<p key={i} className="research-p" dangerouslySetInnerHTML={{ __html: t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>') }} />);
      i++;
    }
    return <div className="research-content">{elements}</div>;
  };

  const formatTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="bci-root">

      {/* Messages */}
      <div className="bci-messages" ref={messagesRef} onScroll={handleMessagesScroll}>
        <div className="bci-messages-inner">
          {messages.length === 0 ? (
            <div className="bci-welcome">
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Sparkles size={32} className="welcome-icon" />
                <h3>Client Relationship Assist</h3>
              </div>
              <p>Your intelligent assistant for client management, portfolio analysis, and relationship insights.</p>
              <div className="bci-welcome-input">
                <form className="bci-input-row" onSubmit={handleSubmit}>
                  <input
                    type="text"
                    name="chatInput"
                    placeholder="Ask me anything — reports, rebalancing, meeting prep, research..."
                    disabled={isLoading}
                    className="bci-input"
                  />
                  <button type="submit" className="bci-send" disabled={isLoading}><Send size={18} /></button>
                </form>
                <SuggestedPrompts
                  onPromptClick={handleSuggestedPromptClick}
                  isLoading={isLoading}
                  refreshKey={activityRefreshKey}
                />
              </div>
            </div>
          ) : (
            <>
              {messages.map((msg) => (
                <div key={msg.id} className={`chat-message chat-message--${msg.sender}`}>
                  <div className="message-bubble">
                    {msg.isLoading ? (
                      <div className="bci-progress-bubble">
                        {msg.progressVerdict && (
                          <p className="bci-progress-verdict">{msg.progressVerdict}</p>
                        )}
                        <div className="bci-progress-header">
                          <Loader size={13} className="gc-spin" />
                          <span>{msg.progressMsg || 'Working...'}</span>
                          {msg.progressPct > 0 && <span className="bci-progress-pct">{msg.progressPct}%</span>}
                        </div>
                        {msg.progressPct > 0 && (
                          <div className="bci-progress-bar-track">
                            <div className="bci-progress-bar-fill" style={{ width: `${msg.progressPct}%` }} />
                          </div>
                        )}
                      </div>
                    ) : msg.isRebalanceConfirm ? (
                      <div className="bci-rebalance-confirm">
                        <div className="bci-confirm-header">
                          <span className="bci-confirm-badge">Review needed</span>
                          <span className="bci-confirm-client">{msg.confirmClientName}</span>
                        </div>
                        <p className="bci-confirm-verdict">{msg.confirmVerdict}</p>
                        {msg.confirmSignals?.length > 0 && (
                          <div className="bci-confirm-signals">
                            {msg.confirmSignals.map((s, i) => (
                              <div key={i} className="bci-confirm-signal-row">
                                <span className="bci-confirm-signal-name">{s.name}</span>
                                <span className="bci-confirm-signal-detail">{s.detail}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="bci-confirm-actions">
                          <button className="bci-confirm-yes" onClick={() => handleRebalanceConfirm(msg)}>Proceed</button>
                          <button className="bci-confirm-no" onClick={() => setMessages(prev => prev.map(m => m.id === msg.id ? { ...m, isRebalanceConfirm: false, text: 'Rebalance cancelled.' } : m))}>Cancel</button>
                        </div>
                      </div>
                    ) : msg.researchData ? (
                      <MarketResearchResult data={msg.researchData} />
                    ) : msg.isRebalancing ? (
                      <RebalancingChatSummary data={msg.rebalancingData} clientId={msg.clientId} clientName={msg.clientName} />
                    ) : msg.isMeetingCard ? (
                      <MeetingPrepChatSummary meeting={msg.meetingData} meetingId={msg.meetingId} />
                    ) : msg.sections?.length > 0 ? (
                      <div className="sections-list">
                        {msg.sections.map((sec, idx) => (
                          <div key={idx} className="section-item">
                            <SectionErrorBoundary>
                              <SectionResult section={sec.section} data={sec.data} />
                            </SectionErrorBoundary>
                          </div>
                        ))}
                      </div>
                    ) : msg.data ? (
                      <SectionResult section={msg.section} data={msg.data} />
                    ) : (
                      formatMessageWithIcons(msg.text)
                    )}
                  </div>
                  <span className="message-timestamp">{formatTime(msg.timestamp)}</span>
                </div>
              ))}
              <AgentTrace statusHistory={[]} isProcessing={isLoading} researchMode={false} />
            </>
          )}
        </div>
      </div>

      {/* Scroll buttons */}
      {messages.length > 0 && (showScrollTop || showScrollBottom) && (
        <div className="bci-scroll-btns">
          {showScrollTop && <button className="bci-scroll-btn" onClick={scrollToTop}><ArrowUp size={14} /></button>}
          {showScrollBottom && <button className="bci-scroll-btn" onClick={scrollToBottom}><ArrowDown size={14} /></button>}
        </div>
      )}

      {/* Bottom input bar — shown when chat has messages */}
      {messages.length > 0 && (
        <div className="bci-bottom">
          <form className="bci-input-row" onSubmit={handleSubmit}>
            <input
              type="text"
              name="chatInput"
              placeholder="Ask me anything — reports, rebalancing, meeting prep, research..."
              disabled={isLoading}
              className="bci-input"
            />
            <button type="submit" className="bci-send" disabled={isLoading}><Send size={18} /></button>
          </form>
        </div>
      )}

    </div>
  );
};

export default BackendChatInterface;
