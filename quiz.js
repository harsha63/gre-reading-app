// ETS GRE-Style Post-Article Comprehension Quiz & Right/Wrong Answer History

const QuizService = (() => {
  const TYPE_LABELS = {
    main_idea_or_function: "1. Main Idea / Function",
    word_in_context: "2. Word in Context",
    detail: "3. Detail",
  };

  let deps = null;
  let activeQuizState = null; // { articleId, generator, questions, selectedAnswers: {}, submitted: false, attemptId: null }
  let historyFilterResult = "all"; // "all" | "wrong" | "right"
  let historyFilterType = "all"; // "all" | "main_idea_or_function" | "word_in_context" | "detail"
  let expandedAttemptIds = new Set();
  let retryDrafts = {}; // key: `${attemptId}:${questionId}` -> { selectedIndex, checked }

  function init(config) {
    deps = config;
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function seededShuffle(items, seedStr) {
    const arr = items.map((item, idx) => ({ item, idx }));
    let seed = hashString(seedStr || "lexisdaily");
    for (let i = arr.length - 1; i > 0; i--) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function splitSentences(text) {
    return (String(text || "").match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) || [])
      .map((s) => s.trim())
      .filter((s) => s.split(/\s+/).length >= 5);
  }

  function cleanPos(pos) {
    const p = (pos || "").toLowerCase();
    if (p.includes("adj")) return "adjective";
    if (p.includes("verb")) return "verb";
    if (p.includes("adv")) return "adverb";
    if (p.includes("noun")) return "noun";
    return p || "word";
  }

  function conciseDef(def) {
    if (!def) return "";
    let d = def.trim().replace(/\.$/, "");
    // Trim overly long parenthetical or secondary clauses
    const semi = d.indexOf(";");
    if (semi > 24) d = d.slice(0, semi);
    if (d.length > 92) {
      d = d.slice(0, 89).replace(/\s+\S*$/, "") + "...";
    }
    return d.charAt(0).toUpperCase() + d.slice(1);
  }

  function extractTopicPhrase(article) {
    const raw = (article.title || "").replace(/^Starter\s+\w+\s+Passage:\s*/i, "").trim();
    const words = raw.split(/\s+/).slice(0, 9).join(" ");
    return words || "the passage's central subject";
  }

  function letterOf(idx) {
    return ["A", "B", "C", "D", "E"][idx] || "?";
  }

  // ---------- Gemini AI ETS Question Generator ----------
  async function generateWithGemini(apiKey, article) {
    if (!apiKey) return null;
    const paragraphs = Array.isArray(article.paragraphs) && article.paragraphs.length
      ? article.paragraphs
      : [article.summary || ""];
    const numberedText = paragraphs
      .map((p, idx) => `[Paragraph ${idx + 1}] ${p}`)
      .join("\n\n")
      .slice(0, 12000);

    const prompt =
      `You are an ETS GRE Verbal Reasoning question writer. Read the passage below and write exactly 3 rigorous ETS-style multiple-choice questions (5 options each, A-E, exactly 1 unambiguously correct answer and 4 realistic GRE distractors such as extreme claims, scope shifts, opposites, or unstated assumptions).\n\n` +
      `Question 1 MUST have type "main_idea_or_function" (either testing the Main Idea / Primary Purpose of the passage OR the rhetorical Function of a specific quoted sentence in a paragraph).\n` +
      `Question 2 MUST have type "word_in_context" (testing the meaning of a specific vocabulary word as used in a quoted sentence of a specific paragraph; set "targetWord" to that exact single word).\n` +
      `Question 3 MUST have type "detail" (a specific Detail or directly supported inference question grounded in the passage).\n\n` +
      `Return strict JSON with key "questions" containing an array of 3 objects in that exact order, each with:\n` +
      `- "type": "main_idea_or_function" | "word_in_context" | "detail"\n` +
      `- "subtype": "sentence_function" | "main_idea" | "word_in_context" | "detail"\n` +
      `- "targetParagraph": 0-based integer index of the paragraph\n` +
      `- "targetSentence": exact verbatim sentence from that paragraph\n` +
      `- "targetWord": exact word (for word_in_context, else "")\n` +
      `- "prompt": full ETS-style question stem\n` +
      `- "options": array of 5 concise option strings (do not prefix with A/B/C/D/E)\n` +
      `- "correctIndex": integer 0..4 (vary across questions, not always 0)\n` +
      `- "explanation": 2-3 sentence ETS-style explanation of why the correct choice is supported and why key distractors fail\n` +
      `- "evidenceQuote": verbatim quote from the passage supporting the answer\n\n` +
      `Title: ${article.title}\n\n${numberedText}`;

    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
        }
      );
      if (!resp.ok) return null;
      const payload = await resp.json();
      const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) return null;
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed?.questions) ? parsed.questions : [];
      if (list.length !== 3) return null;

      const requiredTypes = ["main_idea_or_function", "word_in_context", "detail"];
      const normalized = list.map((q, idx) => {
        const type = requiredTypes.includes(q.type) ? q.type : requiredTypes[idx];
        const options = Array.isArray(q.options) ? q.options.map((o) => String(o || "").trim()).filter(Boolean) : [];
        const correctIndex = Number(q.correctIndex);
        if (options.length !== 5 || Number.isNaN(correctIndex) || correctIndex < 0 || correctIndex > 4) {
          throw new Error("Invalid question shape");
        }
        return {
          id: `${article.id}-gem-${idx + 1}`,
          type,
          typeLabel: TYPE_LABELS[type],
          subtype: q.subtype || type,
          targetParagraph: Math.max(0, Math.min(paragraphs.length - 1, Number(q.targetParagraph) || 0)),
          targetSentence: String(q.targetSentence || "").trim(),
          targetWord: type === "word_in_context" ? String(q.targetWord || "").trim() : "",
          prompt: String(q.prompt || "").trim(),
          options,
          correctIndex,
          explanation: String(q.explanation || "").trim(),
          evidenceQuote: String(q.evidenceQuote || q.targetSentence || "").trim(),
        };
      });
      return normalized;
    } catch (_) {
      return null;
    }
  }

  // ---------- Local / Offline ETS Question Generator ----------
  function buildMainIdeaOrFunctionQuestion(article, paragraphs, seedBase) {
    // Try finding a strong rhetorical sentence in paragraphs 1..N-1 (or 0 if single paragraph)
    const candidateMarkers = [
      {
        rx: /^(however|yet|conversely|by contrast|nonetheless|nevertheless|on the other hand)\b|\b(however|by contrast|conversely)\b/i,
        correct: "To introduce a contrast or qualification that complicates the preceding claim",
        distractors: [
          "To dismiss all prior evidence in the passage as deliberately fabricated",
          "To propose a universal policy mandate unrelated to the passage's topic",
          "To repeat an earlier definition without adding any new analytical distinction",
          "To concede that the passage's central thesis lacks empirical support",
        ],
      },
      {
        rx: /^(for example|for instance|consider|historically|surveys|empirical|data)\b/i,
        correct: "To provide concrete evidence or an illustrative case supporting the surrounding analysis",
        distractors: [
          "To refute the central argument introduced in the opening paragraph",
          "To shift the discussion toward an unrelated speculative prediction",
          "To criticize earlier researchers for relying on quantitative observations",
          "To summarize the final policy recommendations before presenting any premises",
        ],
      },
      {
        rx: /^(because|therefore|consequently|thus|as a result|ultimately)\b/i,
        correct: "To state a consequence or overarching takeaway following from the factors discussed",
        distractors: [
          "To question the accuracy of the examples cited in the preceding paragraph",
          "To introduce a minor chronological digression with no bearing on the main argument",
          "To argue that the phenomenon described earlier is entirely self-correcting",
          "To contrast two unrelated historical periods mentioned nowhere else in the text",
        ],
      },
      {
        rx: /\?$/,
        correct: "To frame a central analytical tension that the passage proceeds to examine",
        distractors: [
          "To imply that no definitive evidence exists anywhere in the field",
          "To shift blame onto individual readers for misunderstanding prior terminology",
          "To conclude the passage by rejecting every viewpoint discussed earlier",
          "To introduce a rhetorical digression unrelated to the article's title",
        ],
      },
    ];

    let chosenSentence = null;
    let chosenParaIdx = 0;
    let chosenRule = null;

    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const sents = splitSentences(paragraphs[pIdx]);
      for (const s of sents) {
        if (s.split(/\s+/).length < 10 || s.split(/\s+/).length > 42) continue;
        for (const rule of candidateMarkers) {
          if (rule.rx.test(s)) {
            chosenSentence = s;
            chosenParaIdx = pIdx;
            chosenRule = rule;
            break;
          }
        }
        if (chosenSentence) break;
      }
      if (chosenSentence) break;
    }

    if (chosenSentence && chosenRule) {
      const shuffled = seededShuffle([chosenRule.correct, ...chosenRule.distractors], seedBase + "-q1");
      const correctIndex = shuffled.findIndex((x) => x.idx === 0);
      return {
        id: `${article.id}-loc-1`,
        type: "main_idea_or_function",
        typeLabel: TYPE_LABELS.main_idea_or_function,
        subtype: "sentence_function",
        targetParagraph: chosenParaIdx,
        targetSentence: chosenSentence,
        targetWord: "",
        prompt: `In paragraph ${chosenParaIdx + 1}, what is the primary rhetorical function of the highlighted sentence: "${chosenSentence}"?`,
        options: shuffled.map((x) => x.item),
        correctIndex,
        explanation: `Look at how the sentence connects to its neighbors in paragraph ${chosenParaIdx + 1}: its phrasing signals a specific logical move (${chosenRule.correct.toLowerCase()}), whereas the other choices overstate, reverse, or mischaracterize its role.`,
        evidenceQuote: chosenSentence,
      };
    }

    // Fallback: Main Idea / Primary Purpose question
    const topic = extractTopicPhrase(article);
    const summaryLine = (article.summary || splitSentences(paragraphs[0])[0] || topic).replace(/\.$/, "");
    const midDetail = splitSentences(paragraphs[Math.min(1, paragraphs.length - 1)])[0] || paragraphs[0];
    const correctOpt = `To examine ${topic.toLowerCase()} by analyzing key mechanisms, tensions, and evidence (${summaryLine.slice(0, 85)}${summaryLine.length > 85 ? "..." : ""})`;
    const distractors = [
      `To argue exclusively for a single rigid solution while ignoring all complicating evidence`,
      `To refute every claim made about ${topic.toLowerCase()} as completely unfounded`,
      `To focus narrowly on one isolated illustration without addressing broader implications`,
      `To catalog purely biographical anecdotes unrelated to ${topic.toLowerCase()}`,
    ];
    const shuffled = seededShuffle([correctOpt, ...distractors], seedBase + "-q1-main");
    const correctIndex = shuffled.findIndex((x) => x.idx === 0);
    return {
      id: `${article.id}-loc-1`,
      type: "main_idea_or_function",
      typeLabel: TYPE_LABELS.main_idea_or_function,
      subtype: "main_idea",
      targetParagraph: 0,
      targetSentence: splitSentences(paragraphs[0])[0] || paragraphs[0],
      targetWord: "",
      prompt: "Which of the following best describes the primary purpose of the passage?",
      options: shuffled.map((x) => x.item),
      correctIndex,
      explanation: `The passage as a whole develops the theme reflected in its opening and summary ("${summaryLine}"), whereas the distractors either narrow the focus to a single detail ("${midDetail.slice(0, 60)}...") or distort the author's balanced stance.`,
      evidenceQuote: splitSentences(paragraphs[0])[0] || summaryLine,
    };
  }

  async function buildWordInContextQuestion(article, paragraphs, usedSentence, seedBase) {
    const seedVocab = (typeof DictionaryService !== "undefined" && DictionaryService.getSeedVocab)
      ? DictionaryService.getSeedVocab()
      : {};
    const seedKeys = Object.keys(seedVocab);

    // 1. Collect all sentences with paragraph index
    const allSents = [];
    paragraphs.forEach((p, pIdx) => {
      splitSentences(p).forEach((s) => allSents.push({ pIdx, text: s }));
    });

    // Helper to pick 4 distractors from seedVocab of matching POS
    const pickDistractors = (targetWord, targetPos, targetDef) => {
      const normPos = cleanPos(targetPos);
      const samePos = seedKeys
        .filter((k) => k !== targetWord && cleanPos(seedVocab[k]?.meanings?.[0]?.partOfSpeech) === normPos)
        .map((k) => conciseDef(seedVocab[k].meanings[0].definition))
        .filter((d) => d && d.toLowerCase() !== targetDef.toLowerCase());

      const anyPos = seedKeys
        .filter((k) => k !== targetWord)
        .map((k) => conciseDef(seedVocab[k]?.meanings?.[0]?.definition))
        .filter((d) => d && d.toLowerCase() !== targetDef.toLowerCase());

      const pool = samePos.length >= 4 ? samePos : [...new Set([...samePos, ...anyPos])];
      const picked = seededShuffle(pool, seedBase + "-wic-dist").slice(0, 4).map((x) => x.item);
      while (picked.length < 4) {
        picked.push(["Completely unrelated", "Temporarily suspended", "Deliberately fabricated", "Uniformly predictable"][picked.length]);
      }
      return picked;
    };

    // 2. First search for any GRE seed word in the article
    let targetMatch = null;
    for (const sObj of allSents) {
      if (sObj.text === usedSentence && allSents.length > 2) continue;
      const words = sObj.text.match(/\b[a-z]{5,}\b/g) || [];
      for (const w of words) {
        if (seedVocab[w] && seedVocab[w].meanings?.[0]?.definition) {
          targetMatch = {
            word: w,
            pIdx: sObj.pIdx,
            sentence: sObj.text,
            pos: seedVocab[w].meanings[0].partOfSpeech,
            definition: conciseDef(seedVocab[w].meanings[0].definition),
          };
          break;
        }
      }
      if (targetMatch) break;
    }

    // 3. Otherwise look up strong lowercase multi-letter words in the passage via DictionaryService
    if (!targetMatch && typeof DictionaryService !== "undefined") {
      const commonSkip = new Set([
        "because", "however", "through", "between", "without", "against", "another",
        "several", "whether", "already", "nothing", "morning", "century", "company",
        "process", "percent", "million", "billion", "country", "problem", "program",
        "example", "general", "further", "actually", "usually", "becomes", "remains",
      ]);
      const candidates = [];
      for (const sObj of allSents) {
        if (sObj.text === usedSentence && allSents.length > 2) continue;
        const words = sObj.text.match(/\b[a-z]{7,14}\b/g) || [];
        for (const w of words) {
          if (!commonSkip.has(w) && !candidates.some((c) => c.word === w)) {
            candidates.push({ word: w, pIdx: sObj.pIdx, sentence: sObj.text });
          }
        }
      }
      for (const cand of candidates.slice(0, 6)) {
        const res = await DictionaryService.lookup(cand.word);
        if (res && res.meanings && res.meanings[0]?.definition) {
          const bestIdx = DictionaryService.pickBestSenseIndex(res.word || cand.word, res.meanings, cand.sentence);
          const m = res.meanings[bestIdx] || res.meanings[0];
          if (m.definition) {
            targetMatch = {
              word: cand.word,
              pIdx: cand.pIdx,
              sentence: cand.sentence,
              pos: m.partOfSpeech,
              definition: conciseDef(m.definition),
            };
            break;
          }
        }
      }
    }

    if (targetMatch) {
      const posLabel = cleanPos(targetMatch.pos);
      const art = /^[aeiou]/i.test(posLabel) ? "an" : "a";
      const distractors = pickDistractors(targetMatch.word, targetMatch.pos, targetMatch.definition);
      const shuffled = seededShuffle([targetMatch.definition, ...distractors], seedBase + "-q2");
      const correctIndex = shuffled.findIndex((x) => x.idx === 0);
      return {
        id: `${article.id}-loc-2`,
        type: "word_in_context",
        typeLabel: TYPE_LABELS.word_in_context,
        subtype: "word_in_context",
        targetParagraph: targetMatch.pIdx,
        targetSentence: targetMatch.sentence,
        targetWord: targetMatch.word,
        prompt: `In paragraph ${targetMatch.pIdx + 1} ("${targetMatch.sentence}"), the word "${targetMatch.word}" (${posLabel}) most nearly means:`,
        options: shuffled.map((x) => x.item),
        correctIndex,
        explanation: `In this sentence, "${targetMatch.word}" functions as ${art} ${posLabel} meaning "${targetMatch.definition.toLowerCase()}." Substituting the other choices breaks the logical flow of the sentence.`,
        evidenceQuote: targetMatch.sentence,
      };
    }

    // Ultra-safe offline fallback if passage is very short and has no lookup matches
    const fallbackSent = allSents[0]?.text || paragraphs[0] || "";
    const fallbackWord = (fallbackSent.match(/\b[a-z]{5,}\b/g) || ["passage"])[0];
    const opts = [
      "As used here, conveying a specific condition or action consistent with the sentence's main contrast",
      "Completely reversing the author's stated premise in the opening clause",
      "Referring to an unrelated quantitative measurement outside the text",
      "Indicating total certainty where the author expresses caution",
      "Serving merely as a decorative proper noun without descriptive content",
    ];
    const shuffled = seededShuffle(opts, seedBase + "-q2-fb");
    return {
      id: `${article.id}-loc-2`,
      type: "word_in_context",
      typeLabel: TYPE_LABELS.word_in_context,
      subtype: "word_in_context",
      targetParagraph: 0,
      targetSentence: fallbackSent,
      targetWord: fallbackWord,
      prompt: `In paragraph 1 ("${fallbackSent}"), how does "${fallbackWord}" function in context?`,
      options: shuffled.map((x) => x.item),
      correctIndex: shuffled.findIndex((x) => x.idx === 0),
      explanation: `Context clues in "${fallbackSent}" support the selected interpretation over the extreme or contradictory alternatives.`,
      evidenceQuote: fallbackSent,
    };
  }

  function buildDetailQuestion(article, paragraphs, usedSentences, seedBase) {
    const allSents = [];
    paragraphs.forEach((p, pIdx) => {
      splitSentences(p).forEach((s) => allSents.push({ pIdx, text: s }));
    });

    // Prefer an unused substantial factual sentence
    const candidates = allSents.filter(
      (s) => !usedSentences.has(s.text) && s.text.split(/\s+/).length >= 12 && s.text.split(/\s+/).length <= 42
    );
    const chosen = candidates[Math.floor(candidates.length / 2)] || allSents[allSents.length - 1] || { pIdx: 0, text: paragraphs[0] || "" };
    const cleanClaim = chosen.text.replace(/\.$/, "");

    // Create distorted GRE distractors grounded in passage language
    const flipPolarity = (sent) => {
      if (/\bcan\b/i.test(sent)) return sent.replace(/\bcan\b/i, "can never");
      if (/\bmay\b/i.test(sent)) return sent.replace(/\bmay\b/i, "never");
      if (/\boften\b/i.test(sent)) return sent.replace(/\boften\b/i, "almost never");
      if (/\brarely\b/i.test(sent)) return sent.replace(/\brarely\b/i, "invariably");
      if (/\bare\b/i.test(sent)) return sent.replace(/\bare\b/i, "are rarely");
      if (/\bis\b/i.test(sent)) return sent.replace(/\bis\b/i, "is not");
      return `Contrary to the passage, ${sent.charAt(0).toLowerCase() + sent.slice(1)} is impossible`;
    };

    const makeExtreme = (sent) =>
      `In every conceivable case without exception, ${sent.charAt(0).toLowerCase() + sent.slice(1).replace(/\b(often|sometimes|may|might|frequently|occasionally|can)\b/gi, "always")}`;

    const otherSent = allSents.find((s) => s.text !== chosen.text)?.text || "";
    const otherSnippet = otherSent.split(/\s+/).slice(0, 7).join(" ");

    const correctOpt = `The passage indicates that ${cleanClaim.charAt(0).toLowerCase() + cleanClaim.slice(1)}.`;
    const distractors = [
      `${flipPolarity(cleanClaim)}.`,
      `${makeExtreme(cleanClaim)}.`,
      `The author asserts that "${otherSnippet}..." completely eliminates the issue described in paragraph ${chosen.pIdx + 1}.`,
      `According to paragraph ${chosen.pIdx + 1}, empirical observers have abandoned all study of this topic.`,
    ];

    const shuffled = seededShuffle([correctOpt, ...distractors], seedBase + "-q3");
    const correctIndex = shuffled.findIndex((x) => x.idx === 0);

    return {
      id: `${article.id}-loc-3`,
      type: "detail",
      typeLabel: TYPE_LABELS.detail,
      subtype: "detail",
      targetParagraph: chosen.pIdx,
      targetSentence: chosen.text,
      targetWord: "",
      prompt: `According to paragraph ${chosen.pIdx + 1}, which of the following statements is directly supported by the passage?`,
      options: shuffled.map((x) => x.item),
      correctIndex,
      explanation: `Paragraph ${chosen.pIdx + 1} explicitly states: "${chosen.text}" The other options introduce reversals, extreme absolutes ("without exception"), or unsupported claims.`,
      evidenceQuote: chosen.text,
    };
  }

  async function generateLocalEtsQuiz(article) {
    const paragraphs = Array.isArray(article.paragraphs) && article.paragraphs.length
      ? article.paragraphs
      : [article.summary || article.title || ""];
    const seedBase = article.id || article.title || "lexis";

    const q1 = buildMainIdeaOrFunctionQuestion(article, paragraphs, seedBase);
    const q2 = await buildWordInContextQuestion(article, paragraphs, q1.targetSentence, seedBase);
    const used = new Set([q1.targetSentence, q2.targetSentence].filter(Boolean));
    const q3 = buildDetailQuestion(article, paragraphs, used, seedBase);
    return [q1, q2, q3];
  }

  // ---------- Quiz Resolution & Caching ----------
  async function getQuestionsForArticle(article, { forceGemini = false } = {}) {
    const state = deps.getState();
    state.quizCache = state.quizCache || {};

    if (!forceGemini && Array.isArray(article.questions) && article.questions.length === 3) {
      return { questions: article.questions, generator: "curated" };
    }

    const cached = state.quizCache[article.id];
    if (!forceGemini && cached && Array.isArray(cached.questions) && cached.questions.length === 3) {
      return cached;
    }

    const geminiKey = (state.settings?.geminiApiKey || "").trim();
    if (geminiKey) {
      const aiQuestions = await generateWithGemini(geminiKey, article);
      if (aiQuestions && aiQuestions.length === 3) {
        const entry = { questions: aiQuestions, generator: "gemini", generatedAt: new Date().toISOString() };
        state.quizCache[article.id] = entry;
        deps.saveState();
        return entry;
      }
    }

    const localQuestions = await generateLocalEtsQuiz(article);
    const entry = { questions: localQuestions, generator: "local", generatedAt: new Date().toISOString() };
    state.quizCache[article.id] = entry;
    deps.saveState();
    return entry;
  }

  function getLatestAttemptForArticle(articleId) {
    const state = deps.getState();
    const list = state.quizHistory || [];
    return list.find((item) => item.articleId === articleId) || null;
  }

  // ---------- Reader Quiz Panel Rendering ----------
  function resetPanelForArticle(article) {
    const panel = document.getElementById("reader-quiz-panel");
    if (!panel || !article) return;

    if (activeQuizState && activeQuizState.articleId === article.id) {
      renderActiveQuiz();
      return;
    }

    const prevAttempt = getLatestAttemptForArticle(article.id);
    if (prevAttempt) {
      panel.classList.remove("hidden");
      panel.innerHTML = `
        <div class="quiz-banner-card">
          <div>
            <div class="eyebrow-dark">ETS Comprehension Check</div>
            <h3 class="quiz-card-heading">Previous Quiz Score: ${prevAttempt.score} / ${prevAttempt.total}</h3>
            <p class="muted-small">Completed on ${esc(new Date(prevAttempt.completedAt).toLocaleDateString())} · Review your right &amp; wrong answers or retake.</p>
          </div>
          <div class="btn-row" style="margin-top:0">
            <button type="button" class="btn secondary" id="btn-quiz-view-last">Review Answers</button>
            <button type="button" class="btn primary" id="btn-quiz-retake">↻ Retake ETS Quiz</button>
          </div>
        </div>
      `;
      document.getElementById("btn-quiz-view-last").onclick = () => {
        loadAttemptIntoReaderReview(prevAttempt);
      };
      document.getElementById("btn-quiz-retake").onclick = () => {
        openQuizForArticle(article, { forceRegenerate: false, autoScroll: true });
      };
    } else {
      panel.classList.add("hidden");
      panel.innerHTML = "";
    }
  }

  function loadAttemptIntoReaderReview(attempt) {
    activeQuizState = {
      articleId: attempt.articleId,
      generator: attempt.generator || "curated",
      questions: attempt.answers.map((a) => ({
        id: a.questionId,
        type: a.type,
        typeLabel: a.typeLabel || TYPE_LABELS[a.type] || "ETS Question",
        targetParagraph: a.targetParagraph,
        targetSentence: a.targetSentence,
        targetWord: a.targetWord,
        prompt: a.prompt,
        options: a.options,
        correctIndex: a.correctIndex,
        explanation: a.explanation,
        evidenceQuote: a.evidenceQuote,
      })),
      selectedAnswers: Object.fromEntries(attempt.answers.map((a) => [a.questionId, a.selectedIndex])),
      submitted: true,
      attemptId: attempt.id,
    };
    renderActiveQuiz();
  }

  async function openQuizForArticle(article, { forceGemini = false, autoScroll = true } = {}) {
    if (!article) return;
    const panel = document.getElementById("reader-quiz-panel");
    panel.classList.remove("hidden");
    panel.innerHTML = `
      <div class="quiz-shell">
        <div class="quiz-loading">Preparing 3 ETS GRE-style questions (Main Idea/Function, Word in Context, Detail)...</div>
      </div>
    `;
    if (autoScroll) {
      panel.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    const resolved = await getQuestionsForArticle(article, { forceGemini });
    activeQuizState = {
      articleId: article.id,
      article,
      generator: resolved.generator,
      questions: resolved.questions,
      selectedAnswers: {},
      submitted: false,
      attemptId: null,
    };
    renderActiveQuiz();
  }

  function renderActiveQuiz() {
    const panel = document.getElementById("reader-quiz-panel");
    if (!panel || !activeQuizState) return;
    const state = deps.getState();
    const { questions, selectedAnswers, submitted, generator, articleId } = activeQuizState;
    const hasGemini = Boolean((state.settings?.geminiApiKey || "").trim());
    const article = activeQuizState.article || deps.getAllArticles().find((a) => a.id === articleId);

    const answeredCount = questions.filter((q) => typeof selectedAnswers[q.id] === "number").length;
    const correctCount = submitted
      ? questions.filter((q) => selectedAnswers[q.id] === q.correctIndex).length
      : 0;

    const sourceLabel =
      generator === "curated"
        ? "Curated ETS GRE Set"
        : generator === "gemini"
        ? "Gemini AI ETS Set"
        : "Passage-Analyzed ETS Set";

    const questionsHtml = questions
      .map((q, qIdx) => {
        const picked = selectedAnswers[q.id];
        const isCorrect = submitted && picked === q.correctIndex;
        const wordSaved = q.targetWord
          ? state.vocab.some((v) => v.word.toLowerCase() === q.targetWord.toLowerCase())
          : false;

        const optionsHtml = q.options
          .map((opt, optIdx) => {
            const classes = ["quiz-option"];
            if (picked === optIdx) classes.push("selected");
            if (submitted) {
              if (optIdx === q.correctIndex) classes.push("correct");
              else if (picked === optIdx && picked !== q.correctIndex) classes.push("wrong");
            }
            return `
              <button type="button"
                      class="${classes.join(" ")}"
                      data-q-id="${esc(q.id)}"
                      data-opt-idx="${optIdx}"
                      ${submitted ? "disabled" : ""}>
                <span class="opt-letter">${letterOf(optIdx)}</span>
                <span class="opt-text">${esc(opt)}</span>
                ${
                  submitted && optIdx === q.correctIndex
                    ? `<span class="opt-tag right">✓ Correct</span>`
                    : submitted && picked === optIdx && picked !== q.correctIndex
                    ? `<span class="opt-tag wrong">✕ Your Pick</span>`
                    : ""
                }
              </button>
            `;
          })
          .join("");

        const feedbackHtml = submitted
          ? `
            <div class="quiz-explanation ${isCorrect ? "ok" : "err"}">
              <div class="quiz-exp-head">
                <strong>${isCorrect ? "✓ Correct!" : `✕ Incorrect (You chose ${letterOf(picked)}, Correct: ${letterOf(q.correctIndex)})`}</strong>
                <div class="mini-actions">
                  <button type="button" class="link-btn" data-qaction="jump-evidence" data-pidx="${q.targetParagraph || 0}" data-quote="${esc(q.targetSentence || q.evidenceQuote || "")}">
                    📍 Highlight in Passage
                  </button>
                  ${
                    q.type === "word_in_context" && q.targetWord
                      ? `<button type="button" class="link-btn" data-qaction="save-word" data-word="${esc(q.targetWord)}" data-sentence="${esc(q.targetSentence || "")}" data-meaning="${esc(q.options[q.correctIndex] || "")}">
                          ${wordSaved ? "✓ In Vocab Vault" : `+ Save "${esc(q.targetWord)}"`}
                        </button>`
                      : ""
                  }
                </div>
              </div>
              <p>${esc(q.explanation)}</p>
              ${q.evidenceQuote ? `<blockquote class="evidence-quote">"${esc(q.evidenceQuote)}"</blockquote>` : ""}
            </div>
          `
          : `
            <div class="quiz-q-tools">
              <button type="button" class="link-btn" data-qaction="jump-evidence" data-pidx="${q.targetParagraph || 0}" data-quote="${esc(q.targetSentence || "")}">
                📍 Locate Paragraph ${(Number(q.targetParagraph) || 0) + 1} in Passage
              </button>
            </div>
          `;

        return `
          <div class="quiz-question-card ${submitted ? (isCorrect ? "q-right" : "q-wrong") : ""}">
            <div class="quiz-q-header">
              <span class="badge quiz-type-badge">${esc(q.typeLabel || TYPE_LABELS[q.type] || `Question ${qIdx + 1}`)}</span>
              ${
                submitted
                  ? `<span class="badge ${isCorrect ? "free-badge" : "wrong-badge"}">${isCorrect ? "✓ Right" : "✕ Wrong"}</span>`
                  : `<span class="muted-small">Question ${qIdx + 1} of 3</span>`
              }
            </div>
            <p class="quiz-prompt">${esc(q.prompt)}</p>
            <div class="quiz-options">${optionsHtml}</div>
            ${feedbackHtml}
          </div>
        `;
      })
      .join("");

    const footerHtml = submitted
      ? `
        <div class="quiz-summary-bar">
          <div>
            <strong>Score: ${correctCount} / ${questions.length}</strong>
            <span class="muted-small"> · Saved to Quiz History so you can revisit right &amp; wrong answers anytime.</span>
          </div>
          <div class="btn-row" style="margin-top:0">
            <button type="button" class="btn secondary" id="btn-quiz-open-history">📚 View Quiz History</button>
            <button type="button" class="btn primary" id="btn-quiz-retry-set">↻ Retake Quiz</button>
          </div>
        </div>
      `
      : `
        <div class="quiz-summary-bar">
          <span class="muted-small">${answeredCount} of ${questions.length} answered</span>
          <button type="button" class="btn primary" id="btn-quiz-submit" ${answeredCount < questions.length ? "disabled" : ""}>
            ✓ Submit All 3 Answers
          </button>
        </div>
      `;

    panel.innerHTML = `
      <div class="quiz-shell">
        <div class="quiz-shell-head">
          <div>
            <div class="eyebrow-dark">${esc(sourceLabel)}</div>
            <h3 class="quiz-card-heading">Post-Reading ETS Comprehension Quiz</h3>
          </div>
          <div class="btn-row" style="margin-top:0">
            ${
              hasGemini
                ? `<button type="button" class="btn secondary" id="btn-quiz-regen-ai" title="Generate fresh AI questions for this passage">✨ New AI Questions</button>`
                : ""
            }
          </div>
        </div>
        ${questionsHtml}
        ${footerHtml}
      </div>
    `;

    // Bind handlers inside panel
    panel.querySelectorAll(".quiz-option").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (activeQuizState.submitted) return;
        activeQuizState.selectedAnswers[btn.dataset.qId] = Number(btn.dataset.optIdx);
        renderActiveQuiz();
      });
    });

    panel.querySelectorAll("[data-qaction='jump-evidence']").forEach((btn) => {
      btn.addEventListener("click", () => {
        deps.openArticleWithHighlight(article, Number(btn.dataset.pidx) || 0, btn.dataset.quote || "");
      });
    });

    panel.querySelectorAll("[data-qaction='save-word']").forEach((btn) => {
      btn.addEventListener("click", () => {
        deps.saveWordFromQuiz({
          word: btn.dataset.word,
          context: btn.dataset.sentence,
          meaning: btn.dataset.meaning,
          article,
        });
        renderActiveQuiz();
      });
    });

    const submitBtn = document.getElementById("btn-quiz-submit");
    if (submitBtn) {
      submitBtn.addEventListener("click", () => submitActiveQuiz(article));
    }

    const retryBtn = document.getElementById("btn-quiz-retry-set");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        activeQuizState.selectedAnswers = {};
        activeQuizState.submitted = false;
        activeQuizState.attemptId = null;
        renderActiveQuiz();
      });
    }

    const regenBtn = document.getElementById("btn-quiz-regen-ai");
    if (regenBtn) {
      regenBtn.addEventListener("click", () => {
        openQuizForArticle(article, { forceGemini: true, autoScroll: false });
      });
    }

    const histBtn = document.getElementById("btn-quiz-open-history");
    if (histBtn) {
      histBtn.addEventListener("click", () => {
        deps.switchView("quizzes");
      });
    }
  }

  function submitActiveQuiz(article) {
    if (!activeQuizState || activeQuizState.submitted) return;
    const { questions, selectedAnswers, generator, articleId } = activeQuizState;
    const resolvedArticle = article || deps.getAllArticles().find((a) => a.id === articleId);

    const answers = questions.map((q) => {
      const selectedIndex = Number(selectedAnswers[q.id]);
      return {
        questionId: q.id,
        type: q.type,
        typeLabel: q.typeLabel || TYPE_LABELS[q.type],
        prompt: q.prompt,
        targetParagraph: q.targetParagraph ?? 0,
        targetSentence: q.targetSentence || "",
        targetWord: q.targetWord || "",
        options: [...q.options],
        selectedIndex,
        correctIndex: q.correctIndex,
        isCorrect: selectedIndex === q.correctIndex,
        explanation: q.explanation,
        evidenceQuote: q.evidenceQuote || "",
      };
    });

    const score = answers.filter((a) => a.isCorrect).length;
    const attempt = {
      id: "qz-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      articleId: resolvedArticle?.id || articleId,
      articleTitle: resolvedArticle?.title || "Reading Passage",
      source: resolvedArticle?.source || "Custom Reading",
      sourceKey: resolvedArticle?.sourceKey || "sciam",
      completedAt: new Date().toISOString(),
      generator: generator || "local",
      score,
      total: answers.length,
      answers,
    };

    const state = deps.getState();
    state.quizHistory = state.quizHistory || [];
    state.quizHistory.unshift(attempt);
    activeQuizState.submitted = true;
    activeQuizState.attemptId = attempt.id;
    expandedAttemptIds.add(attempt.id);

    deps.saveState();
    renderActiveQuiz();
    renderQuizHistoryView();
    deps.showToast(`Quiz recorded: ${score}/${answers.length} correct!`);
  }

  // ---------- Quiz History View (Revisit Right & Wrong Answers) ----------
  function computeQuizStats(history) {
    const byType = {
      main_idea_or_function: { right: 0, total: 0 },
      word_in_context: { right: 0, total: 0 },
      detail: { right: 0, total: 0 },
    };
    let right = 0;
    let total = 0;
    for (const attempt of history) {
      for (const ans of attempt.answers || []) {
        total += 1;
        if (ans.isCorrect) right += 1;
        if (byType[ans.type]) {
          byType[ans.type].total += 1;
          if (ans.isCorrect) byType[ans.type].right += 1;
        }
      }
    }
    return {
      attempts: history.length,
      right,
      wrong: total - right,
      total,
      accuracy: total ? Math.round((right / total) * 100) : 0,
      byType,
    };
  }

  function renderAnswerBreakdownCard(attempt, ans) {
    const retryKey = `${attempt.id}:${ans.questionId}`;
    const draft = retryDrafts[retryKey];
    const hasRetried = Boolean(draft && draft.checked);

    return `
      <div class="qh-question-card ${ans.isCorrect ? "q-right" : "q-wrong"}">
        <div class="quiz-q-header">
          <div class="inline-row" style="align-items:center; flex-wrap:wrap">
            <span class="badge quiz-type-badge">${esc(ans.typeLabel || TYPE_LABELS[ans.type])}</span>
            <span class="badge source-${esc(attempt.sourceKey || "sciam")}">${esc(attempt.source || "Passage")}</span>
            <span class="muted-small" style="margin:0">${esc(attempt.articleTitle)} · ${esc(new Date(attempt.completedAt).toLocaleDateString())}</span>
          </div>
          <span class="badge ${ans.isCorrect ? "free-badge" : "wrong-badge"}">
            ${ans.isCorrect ? "✓ Answered Right" : "✕ Answered Wrong"}
          </span>
        </div>

        <p class="quiz-prompt">${esc(ans.prompt)}</p>

        <div class="qh-options-list">
          ${ans.options
            .map((opt, idx) => {
              const isRight = idx === ans.correctIndex;
              const isUserPick = idx === ans.selectedIndex;
              const cls = ["qh-option"];
              if (isRight) cls.push("correct");
              else if (isUserPick) cls.push("wrong");
              return `
                <div class="${cls.join(" ")}">
                  <span class="opt-letter">${letterOf(idx)}</span>
                  <span class="opt-text">${esc(opt)}</span>
                  ${isRight ? `<span class="opt-tag right">✓ Correct</span>` : ""}
                  ${isUserPick && !isRight ? `<span class="opt-tag wrong">✕ Your Answer</span>` : ""}
                  ${isUserPick && isRight ? `<span class="opt-tag right">✓ Your Answer</span>` : ""}
                </div>
              `;
            })
            .join("")}
        </div>

        <div class="quiz-explanation ${ans.isCorrect ? "ok" : "err"}">
          <p>${esc(ans.explanation)}</p>
          ${ans.evidenceQuote ? `<blockquote class="evidence-quote">"${esc(ans.evidenceQuote)}"</blockquote>` : ""}
        </div>

        ${
          draft
            ? `
            <div class="qh-retry-box">
              <div class="field-label">Quick Self-Retest (does not alter original attempt)</div>
              <div class="quiz-options">
                ${ans.options
                  .map((opt, idx) => {
                    const classes = ["quiz-option"];
                    if (draft.selectedIndex === idx) classes.push("selected");
                    if (hasRetried) {
                      if (idx === ans.correctIndex) classes.push("correct");
                      else if (draft.selectedIndex === idx) classes.push("wrong");
                    }
                    return `
                      <button type="button" class="${classes.join(" ")}"
                        data-qh-action="retry-pick"
                        data-rkey="${esc(retryKey)}"
                        data-opt-idx="${idx}"
                        ${hasRetried ? "disabled" : ""}>
                        <span class="opt-letter">${letterOf(idx)}</span>
                        <span class="opt-text">${esc(opt)}</span>
                      </button>
                    `;
                  })
                  .join("")}
              </div>
              ${
                hasRetried
                  ? `<div class="muted-small" style="margin-top:6px"><strong>${draft.selectedIndex === ans.correctIndex ? "✓ Nailed it on retry!" : `✕ Still tricky — correct is ${letterOf(ans.correctIndex)}.`}</strong></div>`
                  : `<button type="button" class="btn primary" style="margin-top:8px" data-qh-action="retry-check" data-rkey="${esc(retryKey)}" ${typeof draft.selectedIndex !== "number" ? "disabled" : ""}>Check Retry</button>`
              }
            </div>
          `
            : ""
        }

        <div class="qh-card-actions">
          <button type="button" class="btn secondary" data-qh-action="open-passage" data-article-id="${esc(attempt.articleId)}" data-pidx="${ans.targetParagraph || 0}" data-quote="${esc(ans.targetSentence || ans.evidenceQuote || "")}">
            📖 Open Passage &amp; Highlight
          </button>
          <button type="button" class="btn ghost" data-qh-action="toggle-retry" data-rkey="${esc(retryKey)}">
            ${draft ? "Close Retry" : "↻ Practice This Question Again"}
          </button>
        </div>
      </div>
    `;
  }

  function renderQuizHistoryView() {
    const container = document.getElementById("quiz-history-content");
    const statsEl = document.getElementById("quiz-history-stats");
    if (!container || !statsEl) return;

    const state = deps.getState();
    const history = state.quizHistory || [];
    const stats = computeQuizStats(history);

    const pct = (obj) => (obj.total ? `${Math.round((obj.right / obj.total) * 100)}% (${obj.right}/${obj.total})` : "—");

    statsEl.innerHTML = `
      <div class="stat-card">
        <div class="stat-label">Quizzes Completed</div>
        <div class="stat-value">${stats.attempts}</div>
        <div class="stat-sub">${stats.total} ETS questions answered</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Overall Accuracy</div>
        <div class="stat-value">${stats.accuracy}%</div>
        <div class="stat-sub"><span style="color:var(--green)">${stats.right} right</span> · <span style="color:var(--accent)">${stats.wrong} wrong</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Main Idea / Function</div>
        <div class="stat-value" style="font-size:1.25rem">${pct(stats.byType.main_idea_or_function)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Word in Context / Detail</div>
        <div class="stat-value" style="font-size:1.05rem; line-height:1.4">
          Context: ${pct(stats.byType.word_in_context)}<br/>
          Detail: ${pct(stats.byType.detail)}
        </div>
      </div>
    `;

    // Sync filter chip active classes
    document.querySelectorAll("#quiz-result-filters .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.qrfilter === historyFilterResult);
    });
    const typeSel = document.getElementById("quiz-type-filter");
    if (typeSel) typeSel.value = historyFilterType;

    if (!history.length) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>No ETS comprehension quizzes completed yet</h3>
          <p>Open any article in the <strong>Reader</strong> and click <strong>📝 Take ETS Comprehension Quiz</strong> after reading to build your right/wrong review archive.</p>
        </div>
      `;
      return;
    }

    // Question-level mode when filtering specifically for Right or Wrong answers, or by specific question type
    if (historyFilterResult !== "all" || historyFilterType !== "all") {
      const matchingItems = [];
      for (const attempt of history) {
        for (const ans of attempt.answers || []) {
          if (historyFilterResult === "wrong" && ans.isCorrect) continue;
          if (historyFilterResult === "right" && !ans.isCorrect) continue;
          if (historyFilterType !== "all" && ans.type !== historyFilterType) continue;
          matchingItems.push({ attempt, ans });
        }
      }

      if (!matchingItems.length) {
        container.innerHTML = `
          <div class="empty-state">
            <h3>No ${historyFilterResult === "wrong" ? "wrong" : historyFilterResult === "right" ? "right" : "matching"} answers in this filter</h3>
            <p>Switch filters above to view all quiz attempts.</p>
          </div>
        `;
        return;
      }

      container.innerHTML = `
        <div class="qh-questions-list">
          ${matchingItems.map(({ attempt, ans }) => renderAnswerBreakdownCard(attempt, ans)).join("")}
        </div>
      `;
      bindHistoryHandlers(container);
      return;
    }

    // Default "All Attempts" view: grouped by article attempt with expandable right/wrong breakdown
    container.innerHTML = `
      <div class="qh-attempts-list">
        ${history
          .map((attempt) => {
            const expanded = expandedAttemptIds.has(attempt.id);
            const pills = (attempt.answers || [])
              .map(
                (a, idx) =>
                  `<span class="badge ${a.isCorrect ? "free-badge" : "wrong-badge"}" title="${esc(a.typeLabel)}">Q${idx + 1} ${a.isCorrect ? "✓" : "✕"}</span>`
              )
              .join("");

            return `
              <div class="panel qh-attempt-card">
                <div class="qh-attempt-head">
                  <div>
                    <div class="inline-row" style="align-items:center; flex-wrap:wrap; margin-bottom:6px">
                      <span class="badge source-${esc(attempt.sourceKey || "sciam")}">${esc(attempt.source)}</span>
                      <span class="badge ${attempt.score === attempt.total ? "free-badge" : "length-long"}">Score: ${attempt.score} / ${attempt.total}</span>
                      ${pills}
                    </div>
                    <h3 style="margin:0 0 4px">${esc(attempt.articleTitle)}</h3>
                    <div class="muted-small" style="margin:0">Completed ${esc(new Date(attempt.completedAt).toLocaleString())}</div>
                  </div>
                  <div class="btn-row" style="margin-top:0">
                    <button type="button" class="btn secondary" data-qh-action="toggle-expand" data-attempt-id="${esc(attempt.id)}">
                      ${expanded ? "▲ Hide Answers" : "▼ Review Right & Wrong"}
                    </button>
                    <button type="button" class="btn ghost" data-qh-action="retake-article" data-article-id="${esc(attempt.articleId)}">
                      ↻ Retake
                    </button>
                  </div>
                </div>
                ${
                  expanded
                    ? `<div class="qh-expanded-body">
                        ${(attempt.answers || []).map((ans) => renderAnswerBreakdownCard(attempt, ans)).join("")}
                      </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    bindHistoryHandlers(container);
  }

  function bindHistoryHandlers(container) {
    container.querySelectorAll("[data-qh-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.qhAction;
        if (action === "toggle-expand") {
          const id = btn.dataset.attemptId;
          if (expandedAttemptIds.has(id)) expandedAttemptIds.delete(id);
          else expandedAttemptIds.add(id);
          renderQuizHistoryView();
        } else if (action === "open-passage") {
          const article = deps.getAllArticles().find((a) => a.id === btn.dataset.articleId);
          if (!article) {
            return deps.showToast("Original passage is no longer in local catalog.");
          }
          deps.openArticleWithHighlight(article, Number(btn.dataset.pidx) || 0, btn.dataset.quote || "");
        } else if (action === "retake-article") {
          const article = deps.getAllArticles().find((a) => a.id === btn.dataset.articleId);
          if (!article) {
            return deps.showToast("Original passage is no longer in local catalog.");
          }
          deps.openArticleWithHighlight(article, 0, "");
          openQuizForArticle(article, { forceGemini: false, autoScroll: true });
        } else if (action === "toggle-retry") {
          const key = btn.dataset.rkey;
          if (retryDrafts[key]) delete retryDrafts[key];
          else retryDrafts[key] = { selectedIndex: null, checked: false };
          renderQuizHistoryView();
        } else if (action === "retry-pick") {
          const key = btn.dataset.rkey;
          if (!retryDrafts[key] || retryDrafts[key].checked) return;
          retryDrafts[key].selectedIndex = Number(btn.dataset.optIdx);
          renderQuizHistoryView();
        } else if (action === "retry-check") {
          const key = btn.dataset.rkey;
          if (!retryDrafts[key]) return;
          retryDrafts[key].checked = true;
          renderQuizHistoryView();
        }
      });
    });
  }

  function setHistoryFilters({ resultFilter, typeFilter }) {
    if (resultFilter !== undefined) historyFilterResult = resultFilter;
    if (typeFilter !== undefined) historyFilterType = typeFilter;
    renderQuizHistoryView();
  }

  return {
    init,
    openQuizForArticle,
    resetPanelForArticle,
    getLatestAttemptForArticle,
    renderQuizHistoryView,
    setHistoryFilters,
  };
})();
