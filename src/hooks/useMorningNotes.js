import { useState, useEffect, useRef, useCallback } from 'react';
import { getApiUrl } from '../config/api';
import { MORNING_NOTE_DEFAULTS } from '../config/morningNotesDefaults';

const ERROR_PHRASES = [
  'experiencing issues',
  'cannot access',
  'try again later',
  'apologize for the inconvenience',
  'technical issue',
  'tool failure',
  'unable to complete',
];

const isBackendError = (output = '') =>
  ERROR_PHRASES.some((p) => output.toLowerCase().includes(p));

export const parseSections = (output = '') => {
  const lines = output.split('\n');
  const sections = [];
  let current = null;
  let inChecklist = false;

  const KNOWN_SECTIONS = /^(Trade Ideas|Market Recap|Macro Update|Market Tone|Top Picks|Key Risks|Watch List|Action Items|Client Impact|Risk Factors)$/i;

  const cleanLine = (line) =>
    line.replace(/\*\*([^*]+)\*\*:/g, '$1:').replace(/^\*+\s+/, '').replace(/^-\s+/, '').trim();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Stop at checklist markers — but NOT plain --- dividers (used as section separators)
    if (
      trimmed === '***' ||
      /^\*{3,}$/.test(trimmed) ||
      /^\[x\]/i.test(trimmed) ||
      /^\[\s\]/i.test(trimmed) ||
      trimmed.toLowerCase().includes('completeness checklist') ||
      (trimmed.startsWith('**') && trimmed.endsWith('**') && /checklist|skipped:/i.test(trimmed))
    ) {
      inChecklist = true;
      continue;
    }
    if (inChecklist) continue;

    // Detect section headers — handles: **Title**, ### **Title**, # Title
    // Lines starting with - or * bullet prefix are NEVER section headers — always body content
    const isBullet = /^[-*]\s+/.test(trimmed);

    const stripped = trimmed.replace(/^#{1,4}\s+/, '').replace(/^[*\-]\s+/, '');
    const boldCandidate = !isBullet && stripped.startsWith('**') && stripped.endsWith('**') && stripped.length > 4
      ? stripped
      : (!isBullet && stripped.startsWith('**') ? stripped.split('**').slice(0, 3).join('**') + (stripped.endsWith('**') ? '' : '') : null);

    // Also handle plain markdown headings: ### Title (no bold)
    const headingMatch = !isBullet && trimmed.match(/^#{1,4}\s+(.+)$/);
    const rawTitle = boldCandidate
      ? boldCandidate.slice(2, boldCandidate.lastIndexOf('**')).trim()
      : (headingMatch ? headingMatch[1].replace(/\*\*/g, '').trim() : null);

    if (rawTitle) {
      const hasDigits = /\d/.test(rawTitle);
      if (hasDigits) { /* skip date lines */ }
      else if (/^(Coverage|Sector Coverage|Analyst Name|Coverage Universe):/i.test(rawTitle)) { /* skip metadata */ }
      else {
        const SECTOR_WORDS = /^(Macro|Equities|Fixed Income|Tech|Healthcare|Energy|Crypto|Real Estate|Global|US|Europe|Asia|Bonds|Commodities)(,\s*(Macro|Equities|Fixed Income|Tech|Healthcare|Energy|Crypto|Real Estate|Global|US|Europe|Asia|Bonds|Commodities))*$/i;
        if (!SECTOR_WORDS.test(rawTitle)) {
          const wordCount = rawTitle.split(/\s+/).length;
          const isSection = /^[A-Z]/.test(rawTitle) &&
            (rawTitle.includes(':') || rawTitle.includes('/') || wordCount >= 3 || KNOWN_SECTIONS.test(rawTitle));
          if (isSection) {
            if (current) sections.push(current);
            current = { title: rawTitle.replace(/:$/, '').trim(), impact: '', detail: [] };
            continue;
          }
        }
      }
    }

    if (current) {
      const cleaned = cleanLine(trimmed);
      if (!cleaned) continue;
      if (!current.impact) {
        current.impact = cleaned;
      } else {
        current.detail.push(cleaned);
      }
    }
  }

  if (current) sections.push(current);

  // Always put Top Call first
  const topCallIdx = sections.findIndex(s => s.title.toLowerCase().includes('top call'));
  if (topCallIdx > 0) {
    const [topCall] = sections.splice(topCallIdx, 1);
    sections.unshift(topCall);
  }

  return sections.map(s => ({
    ...s,
    content: [s.impact, ...s.detail].filter(Boolean),
  }));
};

const useMorningNotes = () => {
  const [sections, setSections] = useState([]);
  const [rawOutput, setRawOutput] = useState('');
  const [topics, setTopics] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [isStale, setIsStale] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(new Date().toISOString());
  const fetchingRef = useRef(false);

  const getConfig = () => {
    try {
      const stored = localStorage.getItem('mn_config');
      if (stored) return { ...MORNING_NOTE_DEFAULTS, ...JSON.parse(stored) };
    } catch { /* ignore */ }
    return MORNING_NOTE_DEFAULTS;
  };

  const applyData = (data, stale = false) => {
    const output = data?.output || '';
    setRawOutput(output);
    setSections(parseSections(output));
    setTopics(data?.topics_covered || []);
    setLastUpdated(data?.timestamp || new Date().toISOString());
    setIsStale(stale);
    setError(null);
  };

  const DUMMY_OUTPUT = import.meta.env.VITE_DUMMY_UI === 'true' ? `**Top Call: Pre-PCE Volatility Elevates Yield Risk Ahead of Thanksgiving Holiday**
Equity futures face moderate downside pressure ahead of a heavy pre-holiday economic data drop, with elevated volatility (VIX at 26.36) driving cautious positioning.
Critical macro catalysts—specifically October Core PCE (3.2% YoY consensus) and the Q3 GDP second estimate (3.4% annualized)—will set rate expectations into December; maintaining a balanced, risk-conscious stance across asset classes.
**US Coverage: Macro, Equities & Fixed Income**
**Overnight & Pre-Market Developments**
Macro: S&P 500 futures are down 0.85% (7,156.50) and Nasdaq futures are off 1.43% (25,901.00) amid light pre-holiday liquidity and position squaring; our view regards this move as macro-driven risk trimming rather than structural trend weakness.
Fixed Income: Benchmark 10-year Treasury yields dropped 1 bps overnight to 4.90%, staying range-bound near key resistance; our view anticipates yields consolidating in the 4.85%–4.95% band barring a sharp inflation surprise.
Equities: Growth and high-beta mega-cap tech lead pre-market declines, while defensives show relative stability; our view favours quality factors with strong cash-flow durability until rate trajectory clarity emerges.
**Key Events Today**
8:30 AM: October Core PCE Inflation (Consensus: 3.2% YoY) & Personal Spending/Income.
8:30 AM: Q3 GDP Second Estimate (Consensus: 3.4% annualized) & Durable Goods Orders (Consensus: +0.7%).
8:30 AM: Initial Jobless Claims for week ended Nov 21 (Consensus: 201k).
10:00 AM: October New Home Sales.
1:00 PM: US Treasury 7-Year Note Auction.
2:00 PM: Federal Reserve Beige Book Release.` : null;

  const fetchMorningNote = useCallback(async (forceRefresh = false) => {
    if (fetchingRef.current && !forceRefresh) return;
    fetchingRef.current = true;
    try {
      if (DUMMY_OUTPUT) {
        applyData({ output: DUMMY_OUTPUT, timestamp: new Date().toISOString(), topics_covered: ['Macro', 'Equities', 'Fixed Income'] }, false);
        return;
      }

      // Check today's cached note first (unless forcing refresh)
      if (!forceRefresh) {
        const cachedDate = localStorage.getItem('mn_date');
        const today = new Date().toISOString().slice(0, 10);
        if (cachedDate === today) {
          const cached = localStorage.getItem('mn_cache');
          if (cached) {
            try {
              applyData(JSON.parse(cached), false);
              return;
            } catch { /* fall through to fetch */ }
          }
        }
      } else {
        localStorage.removeItem('mn_cache');
        localStorage.removeItem('mn_date');
      }

      // On forceRefresh skip GET /today and go straight to generate with force:true
      // On normal load try GET /today first to avoid unnecessary generation
      let genData = null;
      if (!forceRefresh) {
        const todayRes = await fetch(getApiUrl('/api/morning-notes/today'));
        const todayData = await todayRes.json();
        if (todayData.success && todayData.data?.output) {
          const today = new Date().toISOString().slice(0, 10);
          const noteDate = todayData.timestamp?.slice(0, 10);
          const stale = noteDate && noteDate < today;
          const payload = { output: todayData.data.output, timestamp: todayData.timestamp, topics_covered: todayData.topics_covered || [] };
          applyData(payload, stale);
          localStorage.setItem('mn_cache', JSON.stringify(payload));
          localStorage.setItem('mn_date', today);
          return;
        }
      }

      const config = getConfig();
      const genRes = await fetch(getApiUrl('/api/morning-notes/generate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: forceRefresh, config }),
      });
      genData = await genRes.json();

      if (genData.success && genData.data?.output && !isBackendError(genData.data.output)) {
        const today = new Date().toISOString().slice(0, 10);
        const payload = { output: genData.data.output, timestamp: genData.timestamp, topics_covered: genData.topics_covered || [] };
        applyData(payload, false);
        localStorage.setItem('mn_cache', JSON.stringify(payload));
        localStorage.setItem('mn_date', today);
      } else {
        setError('Morning note generation failed');
        setSections([]);
      }
    } catch (err) {
      setError(err.message);
      setSections([]);
    } finally {
      setLoading(false);
      setRefreshing(false);
      fetchingRef.current = false;
    }
  }, [DUMMY_OUTPUT]);

  useEffect(() => {
    fetchMorningNote(false);

    // Schedule a refresh at midnight each day
    const scheduleNextMidnight = () => {
      const now = new Date();
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      const msUntilMidnight = midnight - now;
      return setTimeout(() => {
        fetchMorningNote(true);
        // Re-schedule for the next midnight
        const next = scheduleNextMidnight();
        return next;
      }, msUntilMidnight);
    };

    const timer = scheduleNextMidnight();
    return () => clearTimeout(timer);
  }, [fetchMorningNote]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    fetchMorningNote(true);
  }, [fetchMorningNote]);

  return { sections, rawOutput, topics, loading, refreshing, error, isStale, lastUpdated, refresh };
};

export default useMorningNotes;
