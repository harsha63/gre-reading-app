// Dictionary lookup, morphological fallback, contextual example generator,
// and spoken-meaning semantic scorer (100% client-side, zero subscription).

const DictionaryService = (() => {
  let seedVocab = {};
  const cache = new Map();

  const STOP_WORDS = new Set([
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
    "to", "of", "in", "on", "at", "for", "with", "by", "from", "as", "into",
    "or", "and", "but", "not", "that", "this", "these", "those", "it", "its",
    "something", "someone", "having", "showing", "making", "used", "about",
    "especially", "typically", "usually", "often", "very", "more", "most",
    "way", "state", "quality", "act", "process", "person", "thing", "one"
  ]);

  async function init() {
    try {
      const resp = await fetch("./data/gre_seed_vocab.json");
      if (resp.ok) {
        seedVocab = await resp.json();
      }
    } catch (_) {
      seedVocab = {};
    }
  }

  function cleanWord(raw) {
    return (raw || "")
      .toLowerCase()
      .replace(/^[^a-z]+|[^a-z]+$/g, "")
      .trim();
  }

  function candidateLemmas(word) {
    const w = cleanWord(word);
    if (!w) return [];
    const list = [w];
    if (w.endsWith("ies") && w.length > 4) list.push(w.slice(0, -3) + "y");
    if (w.endsWith("es") && w.length > 4) list.push(w.slice(0, -2));
    if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) list.push(w.slice(0, -1));
    if (w.endsWith("ied") && w.length > 4) list.push(w.slice(0, -3) + "y");
    if (w.endsWith("ed") && w.length > 4) {
      list.push(w.slice(0, -2));
      list.push(w.slice(0, -1));
    }
    if (w.endsWith("ing") && w.length > 5) {
      list.push(w.slice(0, -3));
      list.push(w.slice(0, -3) + "e");
    }
    if (w.endsWith("ly") && w.length > 4) list.push(w.slice(0, -2));
    if (w.endsWith("er") && w.length > 4) {
      list.push(w.slice(0, -2));
      list.push(w.slice(0, -1));
    }
    if (w.endsWith("est") && w.length > 5) {
      list.push(w.slice(0, -3));
      list.push(w.slice(0, -2));
    }
    return [...new Set(list)];
  }

  async function fetchFromFreeDictionary(term) {
    const resp = await fetch(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(term)}`
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!Array.isArray(data) || !data.length) return null;

    const entry = data[0];
    const phonetic =
      entry.phonetic ||
      (entry.phonetics || []).find((p) => p.text)?.text ||
      "";
    const audioUrl =
      (entry.phonetics || []).find((p) => p.audio)?.audio || "";

    const meanings = [];
    for (const m of entry.meanings || []) {
      const pos = m.partOfSpeech || "word";
      for (const d of (m.definitions || []).slice(0, 3)) {
        if (!d.definition) continue;
        meanings.push({
          partOfSpeech: pos,
          definition: d.definition,
          apiExample: d.example || "",
          synonyms: [...(d.synonyms || []), ...(m.synonyms || [])].slice(0, 6),
        });
      }
    }
    if (!meanings.length) return null;

    return {
      word: entry.word || term,
      phonetic,
      audioUrl,
      meanings,
      source: "Free Dictionary API",
    };
  }

  async function fetchFromDatamuse(term) {
    const resp = await fetch(
      `https://api.datamuse.com/words?sp=${encodeURIComponent(term)}&md=dp&max=1`
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!Array.isArray(data) || !data.length || data[0].word.toLowerCase() !== term) {
      return null;
    }
    const defs = data[0].defs || [];
    if (!defs.length) return null;

    const meanings = defs.slice(0, 4).map((raw) => {
      const [posTag, ...rest] = raw.split("\t");
      const posMap = { n: "noun", v: "verb", adj: "adjective", adv: "adverb" };
      return {
        partOfSpeech: posMap[posTag] || posTag || "word",
        definition: rest.join(" ").trim(),
        apiExample: "",
        synonyms: [],
      };
    });

    return {
      word: data[0].word,
      phonetic: "",
      audioUrl: "",
      meanings,
      source: "Datamuse",
    };
  }

  async function lookup(rawWord) {
    const cleaned = cleanWord(rawWord);
    if (!cleaned) return null;
    if (cache.has(cleaned)) return cache.get(cleaned);

    const lemmas = candidateLemmas(cleaned);

    // 1. Try live Free Dictionary API across lemmas
    for (const term of lemmas) {
      try {
        const result = await fetchFromFreeDictionary(term);
        if (result) {
          cache.set(cleaned, result);
          return result;
        }
      } catch (_) {
        // Offline or network blocked; fall through
      }
    }

    // 2. Try offline GRE seed dictionary
    for (const term of lemmas) {
      if (seedVocab[term]) {
        const entry = {
          ...seedVocab[term],
          audioUrl: "",
          source: "Offline GRE Lexicon",
        };
        cache.set(cleaned, entry);
        return entry;
      }
    }

    // 3. Try Datamuse fallback
    for (const term of lemmas) {
      try {
        const result = await fetchFromDatamuse(term);
        if (result) {
          cache.set(cleaned, result);
          return result;
        }
      } catch (_) {
        // Continue
      }
    }

    // 4. Graceful editable fallback
    return {
      word: cleaned,
      phonetic: "",
      audioUrl: "",
      meanings: [
        {
          partOfSpeech: "contextual",
          definition: "",
          apiExample: "",
          synonyms: [],
        },
      ],
      source: "Manual / Context Entry",
    };
  }

  function generateExampleSentence(word, partOfSpeech, definition, contextSentence = "", variantIdx = 0) {
    const w = (word || "").trim();
    if (!w) return "";
    const pos = (partOfSpeech || "").toLowerCase();
    const defLower = (definition || "").toLowerCase();

    const nounTemplates = [
      `In her closing essay, the historian pointed to this ${w} as evidence that institutional change rarely follows a linear path.`,
      `Critics argued that the committee's apparent ${w} masked a deeper disagreement over long-term priorities.`,
      `Despite years of careful forecasting, economists were surprised by the sudden ${w} in regional trade data.`,
      `Rather than dismissing the ${w} out of hand, the researchers examined how it reshaped earlier assumptions.`
    ];

    const verbTemplates = [
      `New regulatory safeguards were introduced to ${w} the risks exposed by last year's supply-chain disruption.`,
      `The newly uncovered correspondence helped ${w} a hypothesis that scholars had debated for decades.`,
      `Without deliberate policy intervention, short-term incentives tend to ${w} the very imbalance they claim to solve.`,
      `Field observations soon began to ${w} what laboratory simulations had only hinted at.`
    ];

    const adjTemplates = [
      `Although the proposal appeared ${w} at first glance, closer scrutiny revealed several enduring structural strengths.`,
      `The essayist's ${w} tone stood in sharp contrast to the heated rhetoric dominating the public debate.`,
      `Skeptics warned that relying on such ${w} evidence could weaken the entire comparative study.`,
      `Historians noted that the treaty's ${w} wording allowed each signatory to claim a domestic victory.`
    ];

    const advTemplates = [
      `The negotiator spoke ${w}, choosing every phrase to avoid foreclosing future diplomatic options.`,
      `Public sentiment shifted ${w} once independent audits confirmed the scale of the shortfall.`,
      `Even seasoned analysts were caught off guard when the index moved so ${w} within a single quarter.`
    ];

    // Pick contextually tailored templates if definition hints at negative/positive/scholarly tone
    let pool = nounTemplates;
    if (pos.includes("verb")) pool = verbTemplates;
    else if (pos.includes("adj")) pool = adjTemplates;
    else if (pos.includes("adv")) pool = advTemplates;
    else if (defLower.startsWith("to ")) pool = verbTemplates;

    // Avoid matching the exact article sentence if user regenerates
    const idx = Math.abs(variantIdx) % pool.length;
    let sentence = pool[idx];
    if (contextSentence && sentence.toLowerCase() === contextSentence.trim().toLowerCase()) {
      sentence = pool[(idx + 1) % pool.length];
    }
    return sentence;
  }

  async function generateWithOptionalGemini(apiKey, word, contextSentence, definition) {
    if (!apiKey) return null;
    const prompt =
      `For the GRE vocabulary word "${word}", given this article sentence: "${contextSentence}"` +
      (definition ? ` and dictionary definition: "${definition}"` : "") +
      `. Return strict JSON with keys: "contextualMeaning" (1 concise sentence explaining the word's meaning in this exact context), ` +
      `"partOfSpeech" (noun/verb/adjective/adverb), and "exampleSentence" (1 original, clear GRE-level sentence using "${word}" naturally, different from the article sentence).`;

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
    try {
      return JSON.parse(rawText);
    } catch (_) {
      return null;
    }
  }

  function tokenizeMeaning(text) {
    return (text || "")
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
  }

  function roughStem(token) {
    return token.replace(/(ingly|edly|tion|sion|ment|ness|able|ible|ing|ies|ied|ly|ed|es|s)$/i, "");
  }

  function scoreSpokenMeaning(spokenText, targetDefinition, synonyms = []) {
    const spokenTokens = tokenizeMeaning(spokenText);
    const spokenStems = new Set(spokenTokens.map(roughStem));

    const targetTokens = tokenizeMeaning(targetDefinition);
    const synTokens = synonyms.flatMap((s) => tokenizeMeaning(s));
    const referenceTokens = [...new Set([...targetTokens, ...synTokens])];

    if (!spokenTokens.length) {
      return { score: 0, matched: [], missed: targetTokens.slice(0, 5), verdict: "No speech detected." };
    }

    const matched = [];
    const missed = [];

    for (const ref of targetTokens) {
      const stem = roughStem(ref);
      const hit =
        spokenTokens.includes(ref) ||
        spokenStems.has(stem) ||
        [...spokenStems].some((s) => s.length >= 4 && (s.startsWith(stem) || stem.startsWith(s)));
      if (hit) matched.push(ref);
      else missed.push(ref);
    }

    // Bonus if user used a valid synonym
    let synonymHits = 0;
    for (const syn of synTokens) {
      const stem = roughStem(syn);
      if (spokenTokens.includes(syn) || spokenStems.has(stem)) {
        synonymHits += 1;
        if (!matched.includes(syn)) matched.push(syn);
      }
    }

    const denom = Math.max(1, targetTokens.length);
    const rawScore = Math.min(100, Math.round(((matched.length + synonymHits * 0.5) / denom) * 100));

    let verdict = "Needs another look — review the core definition below.";
    if (rawScore >= 70) verdict = "Strong recall! You captured the core meaning.";
    else if (rawScore >= 40) verdict = "Partial recall — check the nuance and missed keywords.";

    return {
      score: rawScore,
      matched: [...new Set(matched)].slice(0, 6),
      missed: [...new Set(missed)].slice(0, 5),
      verdict,
    };
  }

  function pickBestSenseIndex(word, meanings, contextSentence = "") {
    if (!Array.isArray(meanings) || meanings.length <= 1) return 0;
    const w = cleanWord(word);
    const s = (contextSentence || "").toLowerCase();
    if (!w || !s) return 0;

    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let preferredPos = null;

    if (new RegExp(`\\bto\\s+${escaped}\\b`).test(s)) {
      preferredPos = "verb";
    } else if (w.endsWith("ly") && meanings.some((m) => m.partOfSpeech === "adverb")) {
      preferredPos = "adverb";
    } else if (
      new RegExp(`\\b(is|are|was|were|be|been|being|seem|seems|seemed|remain|remains|remained|proved|appear|appears|appeared|become|became|strikingly|remarkably|notoriously|increasingly|curiously|equally|very|more|most|so|too|quite)\\s+${escaped}\\b`).test(s)
    ) {
      preferredPos = "adjective";
    } else if (new RegExp(`\\b(a|an|the|this|that|their|its|his|her)\\s+${escaped}\\s+(of|in|on|at|to|for|that|which|between)\\b`).test(s)) {
      preferredPos = "noun";
    }

    if (preferredPos) {
      const idx = meanings.findIndex((m) => (m.partOfSpeech || "").toLowerCase().includes(preferredPos));
      if (idx >= 0) return idx;
    }

    // Prefer adjective/verb/noun over rare senses when standard POS order puts rare noun first
    const adjIdx = meanings.findIndex((m) => m.partOfSpeech === "adjective");
    if (adjIdx >= 0 && meanings[0]?.partOfSpeech === "noun" && /(?:al|ous|ive|ic|ble|ent|ant|ful|less)$/.test(w)) {
      return adjIdx;
    }
    return 0;
  }

  function getSeedVocab() {
    return seedVocab;
  }

  return {
    init,
    cleanWord,
    lookup,
    pickBestSenseIndex,
    generateExampleSentence,
    generateWithOptionalGemini,
    scoreSpokenMeaning,
    getSeedVocab,
  };
})();
