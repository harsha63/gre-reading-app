# LexisDaily — GRE Reading & Contextual Vocabulary App

A zero-subscription static web app built for GRE reading consistency, contextual vocabulary mining, and voice-enabled spaced repetition.

## Features

1. **Daily Reading Streak (`2 Short` or `1 Long` per day)**
   - Short articles (`< 1,100` words, ~3–6 min) count as `0.5` daily goal.
   - Long essays (`>= 1,100` words, ~7+ min) count as `1.0` daily goal.
   - Tracks current streak, best streak, and a 28-day consistency heatmap.

2. **Curated Unread Free Articles Across 4 Publications**
   - **Scientific American** (`scientificamerican.com`)
   - **The Economist** (`economist.com`)
   - **The Atlantic — World** (`theatlantic.com/world/`)
   - **Arts & Letters Daily** (`aldaily.com`)
   - Tracks completed and skipped articles so **articles are never repeated**, prioritizes the newest unread free articles, and filters out paywalled domains/pages via `scripts/fetch_articles.py`.
   - Includes a **Paste Article** importer so any free article you open externally can be read interactively word-by-word.

3. **Interactive Reader & Vocabulary Vault**
   - Tap/click **any word** inside the Reader to inspect its phonetic, part of speech, multiple senses, exact **article sentence context**, and an **auto-generated GRE example sentence** (via Free Dictionary API + Datamuse + offline GRE fallback lexicon, plus optional Gemini API key in Settings).

4. **SM-2 Spaced Repetition + Voice Recall (STT) & Audio (TTS)**
   - **Speak Meaning (Speech-to-Text)**: Speak the definition out loud via `SpeechRecognition` and get an instant concept-match score.
   - **Type Meaning** & **Flashcard Flip** modes.
   - **Text-to-Speech (`🔊`)** for pronouncing words, contexts, examples, and full passages.

5. **Mobile View & PWA**
   - Responsive mobile layout with a thumb-friendly bottom navigation bar and bottom-sheet word inspector.
   - Includes `manifest.json` so you can **Add to Home Screen** on iOS or Android.

---

## Free Hosting on GitHub Pages (No Subscription)

1. Create a public GitHub repository and push the contents of `gre-reading-app/`.
2. Go to **Settings → Pages → Build and deployment**:
   - Source: **Deploy from a branch**
   - Branch: `main` / `/ (root)`
3. Enable the daily article updater:
   - Go to **Settings → Actions → General → Workflow permissions** and ensure **Read and write permissions** is enabled.
   - In the **Actions** tab, you can run **Daily Free GRE Article Curation** manually right away, and it will run automatically every day at `06:00 UTC`.
4. Your app will be live at `https://<your-username>.github.io/<your-repo>/` on both desktop and mobile!

---

## Local Testing

```bash
python3 -m http.server 8080
```
Then open `http://localhost:8080` in your browser.

To run the daily article fetcher locally (requires internet access):
```bash
python3 scripts/fetch_articles.py
```
