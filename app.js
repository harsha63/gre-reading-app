// LexisDaily — GRE Reading Streak, Free Article Curator, Contextual Vocab & Voice SRS

(() => {
  const STORAGE_KEY = "lexisdaily_state_v1";
  const DAY_MS = 24 * 60 * 60 * 1000;

  const SOURCE_META = {
    sciam: { label: "Scientific American", feed: "https://rss.sciam.com/ScientificAmerican-Global" },
    economist: { label: "The Economist", feed: "https://www.economist.com/latest/rss.xml" },
    atlantic: { label: "The Atlantic — World", feed: "https://www.theatlantic.com/feed/channel/world/" },
    aldaily: { label: "Arts & Letters Daily", feed: "https://www.aldaily.com/feed/" },
  };

  const PAYWALLED_DOMAINS = new Set([
    "wsj.com", "ft.com", "nytimes.com", "bloomberg.com", "barrons.com",
    "washingtonpost.com", "newyorker.com", "foreignaffairs.com", "foreignpolicy.com",
    "thetimes.co.uk", "telegraph.co.uk", "harpers.org", "thetls.co.uk"
  ]);

  const defaultState = () => ({
    readArticleIds: [],
    skippedArticleIds: [],
    readHistory: [],       // [{ id, title, source, sourceKey, lengthType, completedAt, status }]
    dailyProgress: {},     // { "YYYY-MM-DD": { short: 0, long: 0, articles: [] } }
    customArticles: [],    // Pasted or live-fetched articles persisted locally
    vocab: [],             // [{ id, word, phonetic, pos, meaning, context, example, synonyms, sourceTitle, sourceUrl, createdAt, srs }]
    quizHistory: [],       // [{ id, articleId, articleTitle, source, sourceKey, completedAt, generator, score, total, answers }]
    quizCache: {},         // { [articleId]: { generator, questions, generatedAt } }
    totalReviews: 0,
    settings: {
      readerTheme: "paper",
      readerFontSize: 18,
      ttsRate: 1.0,
      geminiApiKey: "",
    },
  });

  let state = loadState();
  let catalogArticles = [];
  let activeSourceFilter = "all";
  let activeLengthFilter = "all";
  let activeVocabFilter = "all";
  let vocabSearchQuery = "";
  let currentArticle = null;
  let inspectorContext = { word: "", sentence: "", lookupData: null, exampleVariant: 0 };
  let reviewMode = "speak";
  let reviewQueue = [];
  let currentReviewWord = null;
  let reviewRevealed = false;
  let activeRecognition = null;

  // ---------- Utilities ----------
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
        settings: { ...defaultState().settings, ...(parsed.settings || {}) },
      };
    } catch (_) {
      return defaultState();
    }
  }

  function saveState({ skipCloud = false } = {}) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    updateBadges();
    if (!skipCloud && typeof AuthSyncService !== "undefined") {
      AuthSyncService.scheduleCloudSave();
    }
  }

  function applyStateFromCloud(mergedState) {
    state = {
      ...defaultState(),
      ...mergedState,
      settings: { ...defaultState().settings, ...(mergedState.settings || {}) },
    };
    saveState({ skipCloud: true });
    const box = document.getElementById("reader-article-box");
    if (box) {
      box.classList.remove("theme-paper", "theme-sepia", "theme-night");
      box.classList.add(`theme-${state.settings.readerTheme || "paper"}`);
    }
    document.querySelectorAll(".segmented .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.theme === (state.settings.readerTheme || "paper"));
    });
    const body = document.getElementById("reader-body");
    if (body) {
      body.style.setProperty("--reader-font-size", `${state.settings.readerFontSize || 18}px`);
    }
    renderStreakHero();
    renderCards();
    renderVocab();
    renderStats();
    if (typeof QuizService !== "undefined") {
      QuizService.renderQuizHistoryView();
      if (currentArticle) QuizService.resetPanelForArticle(currentArticle);
    }
  }

  function localDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function shiftDateKey(baseKey, deltaDays) {
    const [y, m, d] = baseKey.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + deltaDays);
    return localDateKey(dt);
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 3000);
  }

  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  // ---------- Streak Engine (2 short OR 1 long = 1.0/day) ----------
  function getDayPoints(dayKey) {
    const entry = state.dailyProgress[dayKey];
    if (!entry) return 0;
    return (entry.short || 0) * 0.5 + (entry.long || 0) * 1.0;
  }

  function computeStreaks() {
    const today = localDateKey();
    const yesterday = shiftDateKey(today, -1);

    let current = 0;
    let cursor = getDayPoints(today) >= 1.0 ? today : getDayPoints(yesterday) >= 1.0 ? yesterday : null;
    while (cursor && getDayPoints(cursor) >= 1.0) {
      current += 1;
      cursor = shiftDateKey(cursor, -1);
    }

    const completeDates = Object.keys(state.dailyProgress)
      .filter((k) => getDayPoints(k) >= 1.0)
      .sort();

    let best = current;
    let run = 0;
    let prev = null;
    for (const k of completeDates) {
      if (prev && shiftDateKey(prev, 1) === k) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > best) best = run;
      prev = k;
    }

    return { current, best };
  }

  function recordArticleCompletion(article) {
    if (!article) return;
    const today = localDateKey();
    if (!state.dailyProgress[today]) {
      state.dailyProgress[today] = { short: 0, long: 0, articles: [] };
    }

    const alreadyRead = state.readArticleIds.includes(article.id);
    if (!alreadyRead) {
      state.readArticleIds.push(article.id);
      if (article.lengthType === "long") state.dailyProgress[today].long += 1;
      else state.dailyProgress[today].short += 1;

      state.dailyProgress[today].articles.push({
        id: article.id,
        title: article.title,
        lengthType: article.lengthType,
      });

      state.readHistory.unshift({
        id: article.id,
        title: article.title,
        source: article.source,
        sourceKey: article.sourceKey,
        url: article.url,
        lengthType: article.lengthType,
        completedAt: new Date().toISOString(),
        status: "read",
      });
    }

    saveState();
    renderStreakHero();
    renderCards();
    renderStats();
    const pts = getDayPoints(today);
    showToast(
      pts >= 1.0
        ? "Daily goal complete! Streak updated."
        : `Logged ${article.lengthType} article (${Math.round(pts * 100)}% of daily goal).`
    );
  }

  function skipArticle(article) {
    if (!state.skippedArticleIds.includes(article.id)) {
      state.skippedArticleIds.push(article.id);
      state.readHistory.unshift({
        id: article.id,
        title: article.title,
        source: article.source,
        sourceKey: article.sourceKey,
        url: article.url,
        lengthType: article.lengthType,
        completedAt: new Date().toISOString(),
        status: "skipped",
      });
      saveState();
      renderCards();
      showToast("Swapped for another unread free article.");
    }
  }

  // ---------- Articles Pool & Selection ----------
  function getAllArticles() {
    const map = new Map();
    for (const a of [...state.customArticles, ...catalogArticles]) {
      if (a && a.id && !map.has(a.id)) map.set(a.id, a);
    }
    return [...map.values()].sort((a, b) =>
      String(b.publishedAt || "").localeCompare(String(a.publishedAt || ""))
    );
  }

  function getUnreadPool() {
    const excluded = new Set([...state.readArticleIds, ...state.skippedArticleIds]);
    return getAllArticles().filter((a) => !excluded.has(a.id));
  }

  function pickDisplayCards() {
    const pool = getUnreadPool().filter((a) => {
      if (activeLengthFilter !== "all" && a.lengthType !== activeLengthFilter) return false;
      if (activeSourceFilter !== "all" && a.sourceKey !== activeSourceFilter) return false;
      return true;
    });

    if (activeSourceFilter !== "all") {
      return pool.slice(0, 6);
    }

    // Default "All 4 Sources": pick the newest unread free article per source first
    const chosen = [];
    const seenIds = new Set();
    for (const key of ["sciam", "economist", "atlantic", "aldaily"]) {
      const match = pool.find((a) => a.sourceKey === key && !seenIds.has(a.id));
      if (match) {
        chosen.push(match);
        seenIds.add(match.id);
      }
    }
    // Add extras if space
    for (const item of pool) {
      if (chosen.length >= 6) break;
      if (!seenIds.has(item.id)) {
        chosen.push(item);
        seenIds.add(item.id);
      }
    }
    return chosen;
  }

  // Live RSS browser refresh (free public CORS-to-JSON bridge + paywall domain filter)
  async function refreshLiveFeeds() {
    const banner = document.getElementById("feed-status-banner");
    banner.classList.remove("hidden");
    banner.textContent = "Checking live RSS feeds across all 4 publications...";

    let added = 0;
    for (const [sourceKey, meta] of Object.entries(SOURCE_META)) {
      try {
        const apiUrl = `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(meta.feed)}`;
        const resp = await fetch(apiUrl);
        if (!resp.ok) continue;
        const data = await resp.json();
        if (data.status !== "ok" || !Array.isArray(data.items)) continue;

        for (const item of data.items.slice(0, 8)) {
          const link = (item.link || "").trim();
          if (!link) continue;
          let host = "";
          try {
            host = new URL(link).hostname.replace(/^www\./, "").toLowerCase();
          } catch (_) {
            continue;
          }
          if (PAYWALLED_DOMAINS.has(host)) continue;

          // Filter Atlantic World if general feed
          if (sourceKey === "atlantic") {
            const lower = link.toLowerCase();
            if (!lower.includes("/international/") && !lower.includes("/world/") && !lower.includes("/global/")) {
              continue;
            }
          }

          const id = "live-" + btoa(unescape(encodeURIComponent(link))).replace(/[^a-zA-Z0-9]/g, "").slice(-16);
          const alreadyKnown = getAllArticles().some((a) => a.id === id || a.url === link);
          if (alreadyKnown) continue;

          const tmpDiv = document.createElement("div");
          tmpDiv.innerHTML = item.content || item.description || "";
          const cleanText = (tmpDiv.textContent || "").replace(/\s+/g, " ").trim();
          const paragraphs = cleanText
            .split(/(?<=[.!?])\s{2,}|\n+/)
            .map((p) => p.trim())
            .filter((p) => p.split(/\s+/).length >= 8);

          const wordCount = Math.max(180, cleanText.split(/\s+/).filter(Boolean).length);
          const lengthType = wordCount >= 1100 ? "long" : "short";

          state.customArticles.unshift({
            id,
            sourceKey,
            source: meta.label,
            title: item.title || "Untitled Article",
            url: link,
            publishedAt: item.pubDate ? new Date(item.pubDate).toISOString() : new Date().toISOString(),
            lengthType,
            wordCount,
            readTimeMin: Math.max(2, Math.round(wordCount / 220)),
            accessStatus: "live_rss",
            isStarter: false,
            summary: cleanText.slice(0, 220) + (cleanText.length > 220 ? "..." : ""),
            paragraphs: paragraphs.length
              ? paragraphs
              : [
                  cleanText || item.title,
                  "Note: Publisher RSS returned a summary preview. Open the original link above and paste the full passage via '+ Paste Article' if you want to tap every word inside LexisDaily.",
                ],
          });
          added += 1;
        }
      } catch (_) {
        // Ignore individual feed CORS/network error
      }
    }

    state.customArticles = state.customArticles.slice(0, 80);
    saveState();
    renderCards();
    if (added > 0) {
      banner.textContent = `Added ${added} new unread articles from live RSS feeds (filtered for non-paywalled domains).`;
    } else {
      banner.textContent =
        "Live RSS refresh could not fetch new open items right now (CORS/network or already up to date). Showing your unread curated library.";
    }
  }

  // ---------- Rendering: Streak & Today's Cards ----------
  function renderStreakHero() {
    const today = localDateKey();
    const entry = state.dailyProgress[today] || { short: 0, long: 0 };
    const pts = getDayPoints(today);
    const pct = Math.min(100, Math.round(pts * 100));
    const { current, best } = computeStreaks();

    document.getElementById("header-streak-num").textContent = current;
    document.getElementById("header-goal-mini").textContent = `${pct}%`;
    document.getElementById("hero-streak-days").textContent = `${current} Day Streak`;
    document.getElementById("best-streak-num").textContent = best;
    document.getElementById("today-short-count").textContent = entry.short || 0;
    document.getElementById("today-long-count").textContent = entry.long || 0;
    document.getElementById("hero-progress-fill").style.width = `${pct}%`;

    const badge = document.getElementById("hero-goal-badge");
    const detail = document.getElementById("hero-streak-detail");
    if (pts >= 1.0) {
      badge.textContent = "Goal Complete ✓";
      badge.classList.add("complete");
      detail.textContent = "Today's reading target is locked in! Keep mining words or review your Vocab Vault.";
    } else if (pts >= 0.5) {
      badge.textContent = "0.5 / 1.0 Goal";
      badge.classList.remove("complete");
      detail.textContent = "Halfway there — read 1 more short article (or 1 long essay) to complete today.";
    } else {
      badge.textContent = "0 / 1.0 Goal";
      badge.classList.remove("complete");
      detail.textContent = "Read 2 short articles (~3–6 min each) or 1 long essay (~7+ min) today to extend your streak.";
    }
  }

  function renderCards() {
    const grid = document.getElementById("cards-grid");
    const cards = pickDisplayCards();

    if (!cards.length) {
      grid.innerHTML = `
        <div class="empty-state">
          <h3>All matching free articles have been read or skipped!</h3>
          <p>Click <strong>↻ Live Refresh</strong>, paste an article from one of the 4 sites, or reset your read history in Streak &amp; Sync.</p>
        </div>
      `;
    } else {
      grid.innerHTML = cards
        .map((a) => {
          const accessLabel =
            a.accessStatus === "free_verified"
              ? "✓ Free Verified"
              : a.accessStatus === "starter_open"
              ? "✓ Free Practice"
              : "✓ Open Feed";
          const lengthBadge =
            a.lengthType === "long"
              ? `<span class="badge length-long">LONG · ~${a.readTimeMin}m (1.0x)</span>`
              : `<span class="badge length-short">SHORT · ~${a.readTimeMin}m (0.5x)</span>`;

          return `
            <article class="article-card" data-article-id="${esc(a.id)}">
              <div>
                <div class="card-meta-row">
                  <span class="badge source-${esc(a.sourceKey)}">${esc(a.source)}</span>
                  <span class="badge free-badge">${accessLabel}</span>
                </div>
                <h3 class="card-title">${esc(a.title)}</h3>
                <div class="card-date">${esc(formatDate(a.publishedAt))} · ${lengthBadge}</div>
                <p class="card-summary">${esc(a.summary)}</p>
              </div>
              <div class="card-actions">
                <button class="btn primary full-width" data-action="read" data-id="${esc(a.id)}">
                  📖 Read &amp; Pick Words
                </button>
                <div class="card-actions-row">
                  <a class="btn secondary" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">
                    Original ↗
                  </a>
                  <button class="btn secondary" data-action="complete" data-id="${esc(a.id)}">
                    ✓ Mark Read
                  </button>
                  <button class="btn ghost" data-action="skip" data-id="${esc(a.id)}" title="Swap for another unread article">
                    Swap
                  </button>
                </div>
              </div>
            </article>
          `;
        })
        .join("");
    }

    // Read history
    document.getElementById("history-count").textContent = state.readHistory.length;
    const histEl = document.getElementById("history-list");
    if (!state.readHistory.length) {
      histEl.innerHTML = `<p class="muted-small">No articles completed or skipped yet.</p>`;
    } else {
      histEl.innerHTML = state.readHistory
        .slice(0, 30)
        .map((h) => {
          const quizAttempt =
            typeof QuizService !== "undefined" ? QuizService.getLatestAttemptForArticle(h.id) : null;
          const quizBadge = quizAttempt
            ? `<span class="badge ${quizAttempt.score === quizAttempt.total ? "free-badge" : "length-long"}">Quiz ${quizAttempt.score}/${quizAttempt.total}</span>`
            : "";
          return `
          <div class="history-item">
            <div>
              <strong>${esc(h.title)}</strong> ${quizBadge}
              <div class="muted-small">${esc(h.source)} · ${esc(h.lengthType)} · ${esc(h.status)} on ${esc(formatDate(h.completedAt))}</div>
            </div>
            <div class="btn-row" style="margin-top:0">
              <button class="btn ghost" data-action="reopen" data-id="${esc(h.id)}">Open</button>
              <button class="btn secondary" data-action="quiz-reopen" data-id="${esc(h.id)}">${quizAttempt ? "Review Quiz" : "Take Quiz"}</button>
            </div>
          </div>
        `;
        })
        .join("");
    }
  }

  // ---------- Interactive Reader & Word Picker ----------
  function openArticleInReader(article, { switchTab = true } = {}) {
    if (!article) return;
    currentArticle = article;
    if (switchTab) switchView("reader");

    const metaEl = document.getElementById("reader-meta");
    metaEl.innerHTML = `
      <span class="badge source-${esc(article.sourceKey)}">${esc(article.source)}</span>
      <span class="badge ${article.lengthType === "long" ? "length-long" : "length-short"}">
        ${article.lengthType === "long" ? "LONG" : "SHORT"} · ${article.wordCount} words (~${article.readTimeMin} min)
      </span>
      <span class="badge free-badge">✓ Free / Unread</span>
    `;
    document.getElementById("reader-title").textContent = article.title;

    const savedSet = new Set(state.vocab.map((v) => v.word.toLowerCase()));
    const bodyEl = document.getElementById("reader-body");
    const paragraphs = Array.isArray(article.paragraphs) && article.paragraphs.length
      ? article.paragraphs
      : [article.summary || ""];

    bodyEl.innerHTML = paragraphs
      .map((para, pIdx) => {
        const tokens = para.split(/(\s+)/).map((tok) => {
          if (/^\s+$/.test(tok)) return tok;
          const cleaned = DictionaryService.cleanWord(tok);
          if (!cleaned || cleaned.length < 2) return esc(tok);
          const isSaved = savedSet.has(cleaned);
          return `<span class="word-token${isSaved ? " saved-vocab-token" : ""}" data-word="${esc(cleaned)}" data-pidx="${pIdx}">${esc(tok)}</span>`;
        });
        return `<p data-pidx="${pIdx}">${tokens.join("")}</p>`;
      })
      .join("");

    const origLink = document.getElementById("reader-original-link");
    if (article.url) {
      origLink.href = article.url;
      origLink.classList.remove("hidden");
    } else {
      origLink.classList.add("hidden");
    }

    const quizBtn = document.getElementById("btn-take-quiz");
    if (quizBtn) {
      quizBtn.classList.remove("hidden");
      const prevAttempt =
        typeof QuizService !== "undefined" ? QuizService.getLatestAttemptForArticle(article.id) : null;
      quizBtn.textContent = prevAttempt
        ? `📝 ETS Quiz (${prevAttempt.score}/${prevAttempt.total})`
        : "📝 Take ETS Quiz (3 Qs)";
    }

    const doneBtn = document.getElementById("btn-mark-article-done");
    doneBtn.classList.remove("hidden");
    const isRead = state.readArticleIds.includes(article.id);
    doneBtn.textContent = isRead
      ? "✓ Already Counted Today"
      : `✓ Mark Read (+${article.lengthType === "long" ? "1.0" : "0.5"} Goal)`;
    doneBtn.disabled = isRead;

    closeWordInspector();
    if (typeof QuizService !== "undefined") {
      QuizService.resetPanelForArticle(article);
    }
  }

  function openArticleWithHighlight(article, paragraphIndex = 0, quote = "") {
    if (!article) return;
    if (!currentArticle || currentArticle.id !== article.id) {
      openArticleInReader(article, { switchTab: true });
    } else {
      switchView("reader");
    }
    setTimeout(() => {
      const bodyEl = document.getElementById("reader-body");
      if (!bodyEl) return;
      bodyEl.querySelectorAll("p.quiz-evidence-highlight").forEach((el) => {
        el.classList.remove("quiz-evidence-highlight");
      });
      const targetPara =
        bodyEl.querySelector(`p[data-pidx="${paragraphIndex}"]`) ||
        bodyEl.querySelector("p");
      if (targetPara) {
        targetPara.classList.add("quiz-evidence-highlight");
        targetPara.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => targetPara.classList.remove("quiz-evidence-highlight"), 4500);
      }
      if (quote) {
        showToast(`Highlighted paragraph ${Number(paragraphIndex) + 1}`);
      }
    }, 80);
  }

  async function saveWordFromQuiz({ word, context, meaning, article }) {
    const clean = DictionaryService.cleanWord(word);
    if (!clean) return;
    let phonetic = "";
    let pos = "contextual";
    let example = "";
    let synonyms = [];
    try {
      const data = await DictionaryService.lookup(clean);
      if (data) {
        phonetic = data.phonetic || "";
        const bestIdx = DictionaryService.pickBestSenseIndex(clean, data.meanings || [], context || "");
        const m = data.meanings?.[bestIdx] || data.meanings?.[0];
        if (m) {
          pos = m.partOfSpeech || pos;
          synonyms = m.synonyms || [];
          example = m.apiExample || "";
        }
      }
    } catch (_) {
      // Offline fallback
    }
    saveVocabEntry({
      word: clean,
      phonetic,
      pos,
      meaning: meaning || "",
      context: context || "",
      example,
      synonyms,
      sourceTitle: article?.title || "",
      sourceUrl: article?.url || "",
    });
  }

  function extractSentenceAround(paragraphText, targetWord) {
    const sentences = paragraphText.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [paragraphText];
    const rx = new RegExp(`\\b${targetWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    const found = sentences.find((s) => rx.test(s));
    return (found || paragraphText).trim();
  }

  async function inspectWord(word, paragraphIndex, tokenEl) {
    document.querySelectorAll(".word-token.selected-token").forEach((el) => el.classList.remove("selected-token"));
    if (tokenEl) tokenEl.classList.add("selected-token");

    const paraText =
      (currentArticle && currentArticle.paragraphs && currentArticle.paragraphs[paragraphIndex]) || "";
    const contextSentence = extractSentenceAround(paraText, word);

    inspectorContext = { word, sentence: contextSentence, lookupData: null, exampleVariant: 0 };

    document.getElementById("word-inspector").classList.remove("hidden");
    document.getElementById("reader-layout").classList.add("inspector-open");
    document.getElementById("insp-word").textContent = word;
    document.getElementById("insp-phonetic").textContent = "";
    document.getElementById("insp-dict-source").textContent = "Looking up meaning...";
    document.getElementById("insp-senses").innerHTML = "";
    document.getElementById("insp-pos").value = "";
    document.getElementById("insp-meaning").value = "";
    document.getElementById("insp-context").value = contextSentence;
    document.getElementById("insp-example").value = "";

    const aiBtn = document.getElementById("btn-ai-context");
    aiBtn.classList.toggle("hidden", !state.settings.geminiApiKey);

    const data = await DictionaryService.lookup(word);
    if (inspectorContext.word !== word) return;
    inspectorContext.lookupData = data;

    document.getElementById("insp-word").textContent = data.word || word;
    document.getElementById("insp-phonetic").textContent = data.phonetic || "";
    document.getElementById("insp-dict-source").textContent = `Source: ${data.source}`;

    const bestIdx = DictionaryService.pickBestSenseIndex(
      data.word || word,
      data.meanings,
      contextSentence
    );

    const sensesEl = document.getElementById("insp-senses");
    sensesEl.innerHTML = data.meanings
      .slice(0, 5)
      .map(
        (m, idx) => `
        <button type="button" class="sense-option${idx === bestIdx ? " active" : ""}" data-sense-idx="${idx}">
          <span class="sense-pos">${esc(m.partOfSpeech)}</span>
          <span>${esc(m.definition || "Enter contextual definition manually below")}</span>
        </button>
      `
      )
      .join("");

    applySenseToInspector(bestIdx);
  }

  function applySenseToInspector(idx) {
    const data = inspectorContext.lookupData;
    if (!data || !data.meanings[idx]) return;
    document.querySelectorAll(".sense-option").forEach((b, i) => b.classList.toggle("active", i === idx));
    const sense = data.meanings[idx];
    document.getElementById("insp-pos").value = sense.partOfSpeech || "";
    document.getElementById("insp-meaning").value = sense.definition || "";

    const example =
      (sense.apiExample &&
        sense.apiExample.trim().toLowerCase() !== inspectorContext.sentence.trim().toLowerCase() &&
        sense.apiExample) ||
      DictionaryService.generateExampleSentence(
        data.word || inspectorContext.word,
        sense.partOfSpeech,
        sense.definition,
        inspectorContext.sentence,
        inspectorContext.exampleVariant
      );
    document.getElementById("insp-example").value = example;
  }

  function closeWordInspector() {
    document.getElementById("word-inspector").classList.add("hidden");
    document.getElementById("reader-layout").classList.remove("inspector-open");
    document.querySelectorAll(".word-token.selected-token").forEach((el) => el.classList.remove("selected-token"));
  }

  function saveVocabEntry({ word, phonetic, pos, meaning, context, example, synonyms, sourceTitle, sourceUrl }) {
    const clean = DictionaryService.cleanWord(word);
    if (!clean) return showToast("Enter a valid word.");
    if (!meaning.trim()) return showToast("Please provide a meaning before saving.");

    const existing = state.vocab.find((v) => v.word.toLowerCase() === clean);
    if (existing) {
      existing.pos = pos.trim() || existing.pos;
      existing.meaning = meaning.trim();
      existing.context = context.trim() || existing.context;
      existing.example = example.trim() || existing.example;
      showToast(`Updated "${clean}" in Vocabulary Vault.`);
    } else {
      state.vocab.unshift({
        id: "v-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        word: clean,
        phonetic: phonetic || "",
        pos: pos.trim() || "word",
        meaning: meaning.trim(),
        context: context.trim(),
        example:
          example.trim() ||
          DictionaryService.generateExampleSentence(clean, pos, meaning, context, 0),
        synonyms: synonyms || [],
        sourceTitle: sourceTitle || "",
        sourceUrl: sourceUrl || "",
        createdAt: new Date().toISOString(),
        srs: {
          interval: 0,
          repetitions: 0,
          easeFactor: 2.5,
          nextReviewAt: Date.now(), // Due immediately for first recall!
          lastReviewedAt: null,
        },
      });
      showToast(`Saved "${clean}" to Vocabulary Vault!`);
    }

    saveState();
    renderVocab();
    // Highlight word in reader if open
    document.querySelectorAll(`.word-token[data-word="${CSS.escape(clean)}"]`).forEach((el) => {
      el.classList.add("saved-vocab-token");
    });
  }

  // ---------- Text-to-Speech (TTS) ----------
  function speakText(text) {
    if (!("speechSynthesis" in window)) {
      return showToast("Text-to-Speech is not supported in this browser.");
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-US";
    utter.rate = Number(state.settings.ttsRate || 1.0);
    window.speechSynthesis.speak(utter);
  }

  // ---------- Vocabulary Vault Rendering ----------
  function isWordDue(v) {
    return (v.srs?.nextReviewAt || 0) <= Date.now();
  }

  function isWordMastered(v) {
    return (v.srs?.repetitions || 0) >= 3 && (v.srs?.interval || 0) >= 10;
  }

  function renderVocab() {
    const listEl = document.getElementById("vocab-list");
    const q = vocabSearchQuery.trim().toLowerCase();

    const filtered = state.vocab.filter((v) => {
      if (activeVocabFilter === "due" && !isWordDue(v)) return false;
      if (activeVocabFilter === "learning" && isWordMastered(v)) return false;
      if (activeVocabFilter === "mastered" && !isWordMastered(v)) return false;
      if (q) {
        const hay = `${v.word} ${v.meaning} ${v.context} ${v.example}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <h3>No vocabulary words match yet</h3>
          <p>Open any article in the Reader and tap unfamiliar words—or click <strong>+ Add Word</strong> above.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered
      .map((v) => {
        const due = isWordDue(v);
        const mastered = isWordMastered(v);
        const statusBadge = mastered
          ? `<span class="badge free-badge">Mastered (${v.srs.interval}d)</span>`
          : due
          ? `<span class="badge length-long">Due Now</span>`
          : `<span class="badge length-short">In ${v.srs.interval}d</span>`;

        const highlightedContext = v.context
          ? esc(v.context).replace(
              new RegExp(`\\b(${v.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[a-z]*)\\b`, "gi"),
              "<mark>$1</mark>"
            )
          : "<em>No article context recorded.</em>";

        return `
          <div class="vocab-card" data-vocab-id="${esc(v.id)}">
            <div class="vocab-card-head">
              <div>
                <div class="inline-row" style="align-items:center">
                  <h3 class="vocab-word">${esc(v.word)}</h3>
                  <button class="icon-btn" data-vaction="speak" data-id="${esc(v.id)}" title="Pronounce">🔊</button>
                </div>
                <div class="muted-small">${esc(v.pos)} ${v.phonetic ? `· ${esc(v.phonetic)}` : ""}</div>
              </div>
              ${statusBadge}
            </div>

            <div class="vocab-block">
              <div class="vocab-block-label">Meaning</div>
              <div>${esc(v.meaning)}</div>
            </div>

            <div class="vocab-block">
              <div class="vocab-block-label">
                <span>Article Context</span>
                ${v.context ? `<button class="link-btn" data-vaction="speak-ctx" data-id="${esc(v.id)}">🔊</button>` : ""}
              </div>
              <div>${highlightedContext}</div>
            </div>

            <div class="vocab-block">
              <div class="vocab-block-label">
                <span>Generated Example</span>
                <div>
                  <button class="link-btn" data-vaction="regen-ex" data-id="${esc(v.id)}">↻ New</button>
                  <button class="link-btn" data-vaction="speak-ex" data-id="${esc(v.id)}">🔊</button>
                </div>
              </div>
              <div>${esc(v.example)}</div>
            </div>

            <div class="vocab-card-foot">
              <span>${v.sourceTitle ? esc(v.sourceTitle.slice(0, 34)) : "Manual Entry"}</span>
              <button class="link-btn" data-vaction="delete" data-id="${esc(v.id)}">Delete</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ---------- Spaced Repetition (SM-2) + Speech-to-Text ----------
  function computeNextSrs(srs, grade) {
    const qMap = { again: 1, hard: 3, good: 4, easy: 5 };
    const q = qMap[grade];
    let ef = srs.easeFactor || 2.5;
    let reps = srs.repetitions || 0;
    let interval = srs.interval || 0;

    ef = Math.max(1.3, ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));

    if (q < 3) {
      reps = 0;
      interval = 0;
      return {
        easeFactor: Number(ef.toFixed(2)),
        repetitions: reps,
        interval,
        nextReviewAt: Date.now() + 10 * 60 * 1000,
        lastReviewedAt: Date.now(),
        label: "<10m",
      };
    }

    if (grade === "hard") {
      interval = reps === 0 ? 1 : Math.max(1, Math.round(interval * 1.2));
    } else if (grade === "good") {
      interval = reps === 0 ? 1 : reps === 1 ? 6 : Math.round(interval * ef);
    } else {
      interval = reps === 0 ? 3 : reps === 1 ? 8 : Math.round(interval * ef * 1.3);
    }
    reps += 1;

    return {
      easeFactor: Number(ef.toFixed(2)),
      repetitions: reps,
      interval,
      nextReviewAt: Date.now() + interval * DAY_MS,
      lastReviewedAt: Date.now(),
      label: `${interval}d`,
    };
  }

  function buildReviewQueue() {
    const cram = document.getElementById("toggle-cram-mode").checked;
    reviewQueue = state.vocab
      .filter((v) => cram || isWordDue(v))
      .sort((a, b) => (a.srs?.nextReviewAt || 0) - (b.srs?.nextReviewAt || 0));
    currentReviewWord = reviewQueue[0] || null;
    reviewRevealed = false;
  }

  function renderReviewStage() {
    if (!currentReviewWord || !state.vocab.some((v) => v.id === currentReviewWord.id)) {
      buildReviewQueue();
    }
    const stage = document.getElementById("review-stage");
    const dueCount = state.vocab.filter(isWordDue).length;
    document.getElementById("review-subtitle").textContent =
      `${dueCount} card${dueCount === 1 ? "" : "s"} due now · SM-2 active recall with Voice & Text-to-Speech.`;

    if (!state.vocab.length) {
      stage.innerHTML = `
        <div class="empty-state">
          <h3>Your Vocabulary Vault is empty</h3>
          <p>Read an article and tap unfamiliar words to build your spaced-repetition deck.</p>
        </div>
      `;
      return;
    }

    if (!currentReviewWord) {
      stage.innerHTML = `
        <div class="empty-state">
          <h3>All due reviews complete! 🎉</h3>
          <p>No cards are due right now. Toggle <strong>Practice All</strong> above if you want an extra drill session.</p>
        </div>
      `;
      return;
    }

    const w = currentReviewWord;
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const speechSupported = Boolean(SpeechRec);

    let recallInputHtml = "";
    if (!reviewRevealed) {
      if (reviewMode === "speak") {
        recallInputHtml = `
          <div class="voice-box">
            <p class="muted-small">Say the meaning of <strong>${esc(w.word)}</strong> out loud in your own words:</p>
            ${
              speechSupported
                ? `<button id="btn-mic-recall" class="mic-btn" type="button">🎙️ Tap to Speak Meaning</button>`
                : `<p class="muted-small">Voice recognition (SpeechRecognition) is unavailable in this browser. Use Chrome/Edge/Safari, or switch to Type / Flip mode.</p>`
            }
            <div id="voice-transcript-area" class="transcript-box hidden"></div>
          </div>
          <button id="btn-reveal-card" class="btn primary full-width" type="button">Reveal Meaning &amp; Context</button>
        `;
      } else if (reviewMode === "type") {
        recallInputHtml = `
          <div class="insp-section">
            <label class="field-label" for="typed-recall-input">Type the meaning from memory</label>
            <textarea id="typed-recall-input" rows="2" class="text-input" placeholder="What does ${esc(w.word)} mean?"></textarea>
          </div>
          <div id="typed-feedback-area" class="transcript-box hidden"></div>
          <div class="btn-row">
            <button id="btn-check-typed" class="btn secondary" type="button">Check Meaning</button>
            <button id="btn-reveal-card" class="btn primary" type="button">Reveal Answer</button>
          </div>
        `;
      } else {
        recallInputHtml = `
          <p class="muted" style="margin-bottom:16px">Recall the definition and how it was used in your article, then flip to check.</p>
          <button id="btn-reveal-card" class="btn primary full-width" type="button">Flip Flashcard</button>
        `;
      }
    }

    const answerHtml = reviewRevealed
      ? `
        <div class="vocab-block" style="margin-bottom:10px">
          <div class="vocab-block-label">Meaning (${esc(w.pos)})</div>
          <div><strong>${esc(w.meaning)}</strong></div>
        </div>
        <div class="vocab-block" style="margin-bottom:10px">
          <div class="vocab-block-label">
            <span>Article Context</span>
            <button class="link-btn" id="btn-rev-speak-ctx" type="button">🔊 Listen</button>
          </div>
          <div>${esc(w.context || "No context saved.")}</div>
        </div>
        <div class="vocab-block">
          <div class="vocab-block-label">
            <span>Example Sentence</span>
            <button class="link-btn" id="btn-rev-speak-ex" type="button">🔊 Listen</button>
          </div>
          <div>${esc(w.example)}</div>
        </div>
        <div class="srs-grade-row">
          <button class="srs-btn again" data-grade="again">Again<span>${computeNextSrs(w.srs, "again").label}</span></button>
          <button class="srs-btn hard" data-grade="hard">Hard<span>${computeNextSrs(w.srs, "hard").label}</span></button>
          <button class="srs-btn good" data-grade="good">Good<span>${computeNextSrs(w.srs, "good").label}</span></button>
          <button class="srs-btn easy" data-grade="easy">Easy<span>${computeNextSrs(w.srs, "easy").label}</span></button>
        </div>
      `
      : "";

    stage.innerHTML = `
      <div class="review-card">
        <div class="review-word-banner">
          <div>
            <div class="muted-small">${reviewQueue.length} remaining in session</div>
            <h3 class="review-word-title">${esc(w.word)}</h3>
            <div class="muted-small">${esc(w.pos)} ${w.phonetic ? `· ${esc(w.phonetic)}` : ""}</div>
          </div>
          <button id="btn-rev-speak-word" class="btn secondary" type="button" title="Pronounce word">🔊 Listen</button>
        </div>
        ${recallInputHtml}
        <div id="recall-evaluation-persist" class="transcript-box hidden"></div>
        ${answerHtml}
      </div>
    `;

    bindReviewStageHandlers();
  }

  function displayEvaluation(targetEl, spokenOrTyped) {
    const res = DictionaryService.scoreSpokenMeaning(
      spokenOrTyped,
      currentReviewWord.meaning,
      currentReviewWord.synonyms || []
    );
    const cls = res.score >= 70 ? "good" : res.score >= 40 ? "mid" : "low";
    targetEl.classList.remove("hidden");
    targetEl.innerHTML = `
      <span class="score-pill ${cls}">Recall Match: ${res.score}%</span>
      <div><strong>You said:</strong> "${esc(spokenOrTyped)}"</div>
      <div class="muted-small" style="margin-top:4px">${esc(res.verdict)}</div>
      ${res.matched.length ? `<div class="muted-small">Matched concepts: ${esc(res.matched.join(", "))}</div>` : ""}
    `;
  }

  function bindReviewStageHandlers() {
    const speakWordBtn = document.getElementById("btn-rev-speak-word");
    if (speakWordBtn) speakWordBtn.onclick = () => speakText(currentReviewWord.word);

    const speakCtxBtn = document.getElementById("btn-rev-speak-ctx");
    if (speakCtxBtn) speakCtxBtn.onclick = () => speakText(currentReviewWord.context);

    const speakExBtn = document.getElementById("btn-rev-speak-ex");
    if (speakExBtn) speakExBtn.onclick = () => speakText(currentReviewWord.example);

    const revealBtn = document.getElementById("btn-reveal-card");
    if (revealBtn) {
      revealBtn.onclick = () => {
        reviewRevealed = true;
        renderReviewStage();
      };
    }

    const checkTypedBtn = document.getElementById("btn-check-typed");
    if (checkTypedBtn) {
      checkTypedBtn.onclick = () => {
        const text = document.getElementById("typed-recall-input").value.trim();
        const box = document.getElementById("typed-feedback-area");
        if (!text) return showToast("Type your recalled meaning first.");
        displayEvaluation(box, text);
      };
    }

    const micBtn = document.getElementById("btn-mic-recall");
    if (micBtn) {
      micBtn.onclick = () => {
        if (activeRecognition) {
          activeRecognition.stop();
          return;
        }
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        const rec = new SpeechRec();
        rec.lang = "en-US";
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        activeRecognition = rec;

        micBtn.classList.add("listening");
        micBtn.textContent = "⏹ Listening... Tap to Stop";
        const outEl = document.getElementById("voice-transcript-area");
        outEl.classList.remove("hidden");
        outEl.textContent = "Listening...";

        let finalTranscript = "";
        rec.onresult = (evt) => {
          let interim = "";
          for (let i = evt.resultIndex; i < evt.results.length; i++) {
            const tr = evt.results[i][0].transcript;
            if (evt.results[i].isFinal) finalTranscript += tr + " ";
            else interim += tr;
          }
          const combined = (finalTranscript + interim).trim();
          if (combined) outEl.textContent = `"${combined}"`;
        };

        rec.onerror = (evt) => {
          outEl.textContent = `Microphone error: ${evt.error}. Check mic permission or type your answer.`;
          micBtn.classList.remove("listening");
          micBtn.textContent = "🎙️ Tap to Speak Meaning";
          activeRecognition = null;
        };

        rec.onend = () => {
          micBtn.classList.remove("listening");
          micBtn.textContent = "🎙️ Speak Again";
          activeRecognition = null;
          const spoken = finalTranscript.trim() || outEl.textContent.replace(/^"|"$/g, "");
          if (spoken && spoken !== "Listening...") {
            displayEvaluation(outEl, spoken);
          }
        };

        rec.start();
      };
    }

    document.querySelectorAll(".srs-btn").forEach((btn) => {
      btn.onclick = () => {
        const grade = btn.dataset.grade;
        const next = computeNextSrs(currentReviewWord.srs, grade);
        currentReviewWord.srs = {
          easeFactor: next.easeFactor,
          repetitions: next.repetitions,
          interval: next.interval,
          nextReviewAt: next.nextReviewAt,
          lastReviewedAt: next.lastReviewedAt,
        };
        state.totalReviews += 1;
        saveState();

        // Remove from head; if "again", push to end of session queue
        reviewQueue.shift();
        if (grade === "again") {
          reviewQueue.push(currentReviewWord);
        }
        currentReviewWord = reviewQueue[0] || null;
        reviewRevealed = false;
        renderReviewStage();
        renderVocab();
        renderStats();
      };
    });
  }

  // ---------- Stats, Heatmap & Sync ----------
  function renderStats() {
    const { current } = computeStreaks();
    const totalShort = state.readHistory.filter((h) => h.status === "read" && h.lengthType === "short").length;
    const totalLong = state.readHistory.filter((h) => h.status === "read" && h.lengthType === "long").length;
    const masteredCount = state.vocab.filter(isWordMastered).length;

    document.getElementById("stat-streak").textContent = `${current} days`;
    document.getElementById("stat-articles").textContent = totalShort + totalLong;
    document.getElementById("stat-split").textContent = `${totalShort} short · ${totalLong} long`;
    document.getElementById("stat-vocab").textContent = state.vocab.length;
    document.getElementById("stat-mastered").textContent = `${masteredCount} mastered`;
    document.getElementById("stat-reviews").textContent = state.totalReviews || 0;

    // 28-day heatmap
    const today = localDateKey();
    const cells = [];
    for (let i = 27; i >= 0; i--) {
      const k = shiftDateKey(today, -i);
      const pts = getDayPoints(k);
      const cls = pts >= 1.0 ? "complete" : pts > 0 ? "partial" : "";
      const isToday = k === today ? " today" : "";
      const dayNum = k.slice(8);
      cells.push(`<div class="heat-cell ${cls}${isToday}" title="${k}: ${pts} goal">${dayNum}</div>`);
    }
    document.getElementById("heatmap-grid").innerHTML = cells.join("");

    // Settings controls
    document.getElementById("setting-tts-rate").value = state.settings.ttsRate || 1.0;
    document.getElementById("tts-rate-label").textContent = `${Number(state.settings.ttsRate || 1.0).toFixed(1)}x`;
    document.getElementById("setting-gemini-key").value = state.settings.geminiApiKey || "";
  }

  function updateBadges() {
    const due = state.vocab.filter(isWordDue).length;
    document.getElementById("nav-vocab-count").textContent = state.vocab.length;
    document.getElementById("nav-due-count").textContent = due;
    const quizBadge = document.getElementById("nav-quiz-count");
    if (quizBadge) quizBadge.textContent = (state.quizHistory || []).length;
    const mb = document.getElementById("mnav-due-badge");
    mb.textContent = due;
    mb.classList.toggle("hidden", due === 0);
  }

  // ---------- Navigation ----------
  function switchView(viewName) {
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    document.getElementById(`view-${viewName}`).classList.add("active");
    document.querySelectorAll(".nav-btn, .mnav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    if (viewName === "review") {
      buildReviewQueue();
      renderReviewStage();
    } else if (viewName === "vocab") {
      renderVocab();
    } else if (viewName === "quizzes" && typeof QuizService !== "undefined") {
      QuizService.renderQuizHistoryView();
    } else if (viewName === "stats") {
      renderStats();
      if (typeof AuthSyncService !== "undefined") AuthSyncService.updateAuthUi();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    // Nav
    document.querySelectorAll(".nav-btn, .mnav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    document.getElementById("header-streak-pill").addEventListener("click", () => switchView("stats"));
    document.getElementById("btn-back-today").addEventListener("click", () => switchView("today"));

    // Source & length filters
    document.getElementById("source-filters").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#source-filters .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      activeSourceFilter = chip.dataset.source;
      renderCards();
    });

    document.getElementById("length-filter").addEventListener("change", (e) => {
      activeLengthFilter = e.target.value;
      renderCards();
    });

    document.getElementById("btn-refresh-feeds").addEventListener("click", refreshLiveFeeds);

    // Card actions & history reopen
    document.getElementById("view-today").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const id = btn.dataset.id;
      const article = getAllArticles().find((a) => a.id === id);
      if (!article) return;

      if (btn.dataset.action === "read" || btn.dataset.action === "reopen") {
        openArticleInReader(article);
      } else if (btn.dataset.action === "quiz-reopen") {
        openArticleInReader(article);
        if (typeof QuizService !== "undefined") {
          QuizService.openQuizForArticle(article, { autoScroll: true });
        }
      } else if (btn.dataset.action === "complete") {
        recordArticleCompletion(article);
      } else if (btn.dataset.action === "skip") {
        skipArticle(article);
      }
    });

    // Reader word tap
    document.getElementById("reader-body").addEventListener("click", (e) => {
      const token = e.target.closest(".word-token");
      if (!token) return;
      inspectWord(token.dataset.word, Number(token.dataset.pidx), token);
    });

    // Reader controls
    document.getElementById("btn-reader-tts").addEventListener("click", () => {
      if (!currentArticle) return;
      if (window.speechSynthesis?.speaking) {
        window.speechSynthesis.cancel();
        return;
      }
      speakText(`${currentArticle.title}. ${(currentArticle.paragraphs || []).join(" ")}`);
    });

    document.querySelectorAll(".segmented .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".segmented .seg-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const box = document.getElementById("reader-article-box");
        box.classList.remove("theme-paper", "theme-sepia", "theme-night");
        box.classList.add(`theme-${btn.dataset.theme}`);
        state.settings.readerTheme = btn.dataset.theme;
        saveState();
      });
    });

    document.getElementById("btn-font-dec").addEventListener("click", () => {
      state.settings.readerFontSize = Math.max(14, (state.settings.readerFontSize || 18) - 1);
      document.getElementById("reader-body").style.setProperty("--reader-font-size", `${state.settings.readerFontSize}px`);
      saveState();
    });

    document.getElementById("btn-font-inc").addEventListener("click", () => {
      state.settings.readerFontSize = Math.min(24, (state.settings.readerFontSize || 18) + 1);
      document.getElementById("reader-body").style.setProperty("--reader-font-size", `${state.settings.readerFontSize}px`);
      saveState();
    });

    document.getElementById("btn-take-quiz").addEventListener("click", () => {
      if (!currentArticle || typeof QuizService === "undefined") return;
      QuizService.openQuizForArticle(currentArticle, { autoScroll: true });
    });

    document.getElementById("btn-mark-article-done").addEventListener("click", () => {
      if (!currentArticle) return;
      recordArticleCompletion(currentArticle);
      const btn = document.getElementById("btn-mark-article-done");
      btn.textContent = "✓ Counted Today";
      btn.disabled = true;
      if (typeof QuizService !== "undefined" && !QuizService.getLatestAttemptForArticle(currentArticle.id)) {
        QuizService.openQuizForArticle(currentArticle, { autoScroll: true });
      }
    });

    // Word inspector controls
    document.getElementById("btn-close-inspector").addEventListener("click", closeWordInspector);
    document.getElementById("btn-insp-speak").addEventListener("click", () => {
      speakText(document.getElementById("insp-word").textContent);
    });

    document.getElementById("insp-senses").addEventListener("click", (e) => {
      const opt = e.target.closest(".sense-option");
      if (!opt) return;
      applySenseToInspector(Number(opt.dataset.senseIdx));
    });

    document.getElementById("btn-regen-example").addEventListener("click", () => {
      inspectorContext.exampleVariant += 1;
      const word = document.getElementById("insp-word").textContent;
      const pos = document.getElementById("insp-pos").value;
      const meaning = document.getElementById("insp-meaning").value;
      const ctx = document.getElementById("insp-context").value;
      document.getElementById("insp-example").value = DictionaryService.generateExampleSentence(
        word,
        pos,
        meaning,
        ctx,
        inspectorContext.exampleVariant
      );
    });

    document.getElementById("btn-ai-context").addEventListener("click", async () => {
      const key = state.settings.geminiApiKey;
      if (!key) return;
      showToast("Generating AI contextual nuance...");
      const res = await DictionaryService.generateWithOptionalGemini(
        key,
        document.getElementById("insp-word").textContent,
        document.getElementById("insp-context").value,
        document.getElementById("insp-meaning").value
      );
      if (res) {
        if (res.partOfSpeech) document.getElementById("insp-pos").value = res.partOfSpeech;
        if (res.contextualMeaning) document.getElementById("insp-meaning").value = res.contextualMeaning;
        if (res.exampleSentence) document.getElementById("insp-example").value = res.exampleSentence;
        showToast("Updated with AI contextual nuance.");
      } else {
        showToast("Could not reach Gemini API; keeping local lookup.");
      }
    });

    document.getElementById("btn-save-vocab").addEventListener("click", () => {
      const activeSenseBtn = document.querySelector(".sense-option.active");
      const senseIdx = activeSenseBtn ? Number(activeSenseBtn.dataset.senseIdx) : 0;
      const synonyms = inspectorContext.lookupData?.meanings?.[senseIdx]?.synonyms || [];
      saveVocabEntry({
        word: document.getElementById("insp-word").textContent,
        phonetic: document.getElementById("insp-phonetic").textContent,
        pos: document.getElementById("insp-pos").value,
        meaning: document.getElementById("insp-meaning").value,
        context: document.getElementById("insp-context").value,
        example: document.getElementById("insp-example").value,
        synonyms,
        sourceTitle: currentArticle?.title || "",
        sourceUrl: currentArticle?.url || "",
      });
    });

    // Modals close
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById(btn.dataset.closeModal).classList.add("hidden");
      });
    });

    // Paste article modal
    document.getElementById("btn-open-paste").addEventListener("click", () => {
      document.getElementById("modal-paste").classList.remove("hidden");
    });

    document.getElementById("btn-submit-paste").addEventListener("click", () => {
      const title = document.getElementById("paste-title").value.trim() || "Pasted Reading Passage";
      const sourceKey = document.getElementById("paste-source").value;
      const url = document.getElementById("paste-url").value.trim();
      const rawBody = document.getElementById("paste-body").value.trim();
      if (!rawBody) return showToast("Paste some article text first.");

      const paragraphs = rawBody
        .split(/\n+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const wordCount = rawBody.split(/\s+/).filter(Boolean).length;
      const article = {
        id: "pasted-" + Date.now(),
        sourceKey,
        source: SOURCE_META[sourceKey]?.label || "Custom Reading",
        title,
        url,
        publishedAt: new Date().toISOString(),
        lengthType: wordCount >= 1100 ? "long" : "short",
        wordCount,
        readTimeMin: Math.max(1, Math.round(wordCount / 220)),
        accessStatus: "free_checked",
        isStarter: false,
        summary: paragraphs[0].slice(0, 200),
        paragraphs,
      };
      state.customArticles.unshift(article);
      saveState();
      renderCards();
      document.getElementById("modal-paste").classList.add("hidden");
      document.getElementById("paste-title").value = "";
      document.getElementById("paste-url").value = "";
      document.getElementById("paste-body").value = "";
      openArticleInReader(article);
    });

    // Quick add word modal
    document.getElementById("btn-quick-add-word").addEventListener("click", () => {
      document.getElementById("modal-add-word").classList.remove("hidden");
    });

    document.getElementById("btn-qa-lookup").addEventListener("click", async () => {
      const word = DictionaryService.cleanWord(document.getElementById("qa-word").value);
      if (!word) return;
      const data = await DictionaryService.lookup(word);
      const first = data.meanings[0] || {};
      document.getElementById("qa-pos").value = first.partOfSpeech || "";
      document.getElementById("qa-meaning").value = first.definition || "";
      document.getElementById("qa-example").value =
        first.apiExample ||
        DictionaryService.generateExampleSentence(word, first.partOfSpeech, first.definition, "", 0);
    });

    document.getElementById("btn-qa-regen").addEventListener("click", () => {
      const word = DictionaryService.cleanWord(document.getElementById("qa-word").value);
      const pos = document.getElementById("qa-pos").value;
      const def = document.getElementById("qa-meaning").value;
      const ctx = document.getElementById("qa-context").value;
      document.getElementById("qa-example").value = DictionaryService.generateExampleSentence(
        word,
        pos,
        def,
        ctx,
        Math.floor(Math.random() * 10)
      );
    });

    document.getElementById("btn-qa-save").addEventListener("click", () => {
      saveVocabEntry({
        word: document.getElementById("qa-word").value,
        phonetic: "",
        pos: document.getElementById("qa-pos").value,
        meaning: document.getElementById("qa-meaning").value,
        context: document.getElementById("qa-context").value,
        example: document.getElementById("qa-example").value,
        synonyms: [],
        sourceTitle: "Added Manually",
        sourceUrl: "",
      });
      document.getElementById("modal-add-word").classList.add("hidden");
      ["qa-word", "qa-pos", "qa-meaning", "qa-context", "qa-example"].forEach((id) => {
        document.getElementById(id).value = "";
      });
    });

    // Vocab vault search, filters & card actions
    document.getElementById("vocab-search").addEventListener("input", (e) => {
      vocabSearchQuery = e.target.value;
      renderVocab();
    });

    document.getElementById("vocab-filters").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#vocab-filters .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      activeVocabFilter = chip.dataset.vfilter;
      renderVocab();
    });

    document.getElementById("vocab-list").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-vaction]");
      if (!btn) return;
      const v = state.vocab.find((item) => item.id === btn.dataset.id);
      if (!v) return;
      const action = btn.dataset.vaction;
      if (action === "speak") speakText(v.word);
      else if (action === "speak-ctx") speakText(v.context);
      else if (action === "speak-ex") speakText(v.example);
      else if (action === "regen-ex") {
        v.example = DictionaryService.generateExampleSentence(
          v.word,
          v.pos,
          v.meaning,
          v.context,
          Math.floor(Math.random() * 10)
        );
        saveState();
        renderVocab();
      } else if (action === "delete") {
        state.vocab = state.vocab.filter((item) => item.id !== v.id);
        saveState();
        renderVocab();
      }
    });

    // Review mode controls
    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        reviewMode = btn.dataset.rmode;
        renderReviewStage();
      });
    });

    document.getElementById("toggle-cram-mode").addEventListener("change", () => {
      buildReviewQueue();
      renderReviewStage();
    });

    // Settings, Export & Import
    document.getElementById("setting-tts-rate").addEventListener("input", (e) => {
      document.getElementById("tts-rate-label").textContent = `${Number(e.target.value).toFixed(1)}x`;
    });

    document.getElementById("btn-save-settings").addEventListener("click", () => {
      state.settings.ttsRate = Number(document.getElementById("setting-tts-rate").value);
      state.settings.geminiApiKey = document.getElementById("setting-gemini-key").value.trim();
      saveState();
      showToast("Preferences saved.");
    });

    document.getElementById("btn-export-json").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `lexisdaily-backup-${localDateKey()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    document.getElementById("input-import-json").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        state = {
          ...defaultState(),
          ...parsed,
          settings: { ...defaultState().settings, ...(parsed.settings || {}) },
        };
        saveState();
        renderStreakHero();
        renderCards();
        renderVocab();
        renderStats();
        if (typeof QuizService !== "undefined") {
          QuizService.renderQuizHistoryView();
          if (currentArticle) QuizService.resetPanelForArticle(currentArticle);
        }
        showToast("Backup imported successfully!");
      } catch (_) {
        showToast("Invalid backup JSON file.");
      }
      e.target.value = "";
    });

    document.getElementById("btn-export-csv").addEventListener("click", () => {
      const header = ["word", "part_of_speech", "meaning", "context", "example"];
      const rows = state.vocab.map((v) =>
        [v.word, v.pos, v.meaning, v.context, v.example]
          .map((cell) => `"${String(cell || "").replace(/"/g, '""')}"`)
          .join(",")
      );
      const csv = [header.join(","), ...rows].join("\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `lexisdaily-vocab-${localDateKey()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });

    document.getElementById("btn-reset-demo").addEventListener("click", () => {
      state.readArticleIds = [];
      state.skippedArticleIds = [];
      state.readHistory = [];
      saveState();
      renderCards();
      renderStats();
      showToast("Read & skipped article history cleared.");
    });

    // Quiz history filters
    document.getElementById("quiz-result-filters").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip || typeof QuizService === "undefined") return;
      QuizService.setHistoryFilters({ resultFilter: chip.dataset.qrfilter });
    });

    document.getElementById("quiz-type-filter").addEventListener("change", (e) => {
      if (typeof QuizService === "undefined") return;
      QuizService.setHistoryFilters({ typeFilter: e.target.value });
    });

    // Google SSO / Firebase setup modal
    document.getElementById("btn-sso-save-signin").addEventListener("click", async () => {
      if (typeof AuthSyncService === "undefined") return;
      const raw = document.getElementById("sso-config-input").value;
      const cfg = AuthSyncService.parseFirebaseConfigText(raw);
      if (!cfg) {
        return showToast("Invalid Firebase config. Include apiKey, authDomain, projectId, and appId.");
      }
      AuthSyncService.saveLocalConfig(cfg);
      document.getElementById("modal-sso-setup").classList.add("hidden");
      await AuthSyncService.signInWithGoogle();
    });

    document.getElementById("btn-sso-clear").addEventListener("click", () => {
      if (typeof AuthSyncService === "undefined") return;
      AuthSyncService.clearLocalConfig();
      document.getElementById("sso-config-input").value = "";
      AuthSyncService.updateAuthUi();
      showToast("Saved Firebase config cleared from this browser.");
    });
  }

  // ---------- Bootstrap ----------
  async function init() {
    await DictionaryService.init();
    try {
      const resp = await fetch("./data/articles.json");
      if (resp.ok) {
        const payload = await resp.json();
        catalogArticles = Array.isArray(payload.articles) ? payload.articles : [];
      }
    } catch (_) {
      catalogArticles = [];
    }

    // Apply persisted reader prefs
    const box = document.getElementById("reader-article-box");
    box.classList.remove("theme-paper", "theme-sepia", "theme-night");
    box.classList.add(`theme-${state.settings.readerTheme || "paper"}`);
    document.querySelectorAll(".segmented .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.theme === (state.settings.readerTheme || "paper"));
    });
    document
      .getElementById("reader-body")
      .style.setProperty("--reader-font-size", `${state.settings.readerFontSize || 18}px`);

    if (typeof QuizService !== "undefined") {
      QuizService.init({
        getState: () => state,
        saveState,
        getAllArticles,
        openArticleWithHighlight,
        saveWordFromQuiz,
        showToast,
        updateBadges,
        switchView,
      });
    }

    if (typeof AuthSyncService !== "undefined") {
      AuthSyncService.init({
        defaultState,
        getState: () => state,
        applyStateFromCloud,
        showToast,
        switchView,
      });
    }

    bindEvents();
    updateBadges();
    renderStreakHero();
    renderCards();
    renderVocab();
    if (typeof QuizService !== "undefined") {
      QuizService.renderQuizHistoryView();
    }
    renderStats();

    // Pre-select first starter article so Reader tab is ready if clicked directly
    const firstUnread = getUnreadPool()[0] || getAllArticles()[0];
    if (firstUnread) {
      openArticleInReader(firstUnread, { switchTab: false });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
