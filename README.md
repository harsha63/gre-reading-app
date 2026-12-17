# LexisDaily — GRE Reading & Contextual Vocabulary App

**Live App:** [https://harsha63.github.io/gre-reading-app/](https://harsha63.github.io/gre-reading-app/)  
**Repository:** [https://github.com/harsha63/gre-reading-app](https://github.com/harsha63/gre-reading-app)

A zero-subscription static web app built for GRE reading consistency, contextual vocabulary mining, and voice-enabled spaced repetition.

## High-Level Architecture

![LexisDaily High-Level Architecture](./docs/architecture.png)

*(Vector source: [`docs/architecture.svg`](./docs/architecture.svg))*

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

1. Go to **Settings → Pages → Build and deployment**:
   - Source: **Deploy from a branch**
   - Branch: `main` / `/ (root)`
2. Enable the daily article updater:
   - Go to **Settings → Actions → General → Workflow permissions** and ensure **Read and write permissions** is enabled.
   - In the **Actions** tab, you can run **Daily Free GRE Article Curation** manually right away, and it will run automatically every day at `06:00 UTC`.
3. Access the live app on desktop or mobile at **[https://harsha63.github.io/gre-reading-app/](https://harsha63.github.io/gre-reading-app/)**.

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

---

## Areas to Explore & Next Steps

### a. Enabling Google Sign-In / SSO (Cross-Device Sync)
Currently, all reading streaks, history, and vocabulary live in `localStorage` with JSON export/import. To support seamless login and cloud sync across desktop and mobile without managing custom auth servers:
1. **Pick a free-tier Auth + DB backend** such as **Firebase Authentication + Firestore** or **Supabase Auth + Postgres** (both work directly from a static GitHub Pages frontend using their browser SDKs).
2. **Configure Google OAuth**:
   - Create an OAuth 2.0 Web Client in **Google Cloud Console** and add `https://harsha63.github.io` as an authorized JavaScript origin.
   - Enable the **Google** provider in Firebase/Supabase and paste the Client ID & Secret.
3. **Sync user state**:
   - Add a `Sign in with Google` button in the header (`index.html` / `app.js`).
   - On sign-in, sync `readArticleIds`, `dailyProgress`, `vocab`, and SM-2 `srs` fields to the user's cloud document/row (merging with any existing `localStorage` progress on first login).
   - *(Optional)* Add GitHub or Apple SSO later using the same Firebase/Supabase provider setup.

### b. Monitoring User Analytics for Public Distribution
If you distribute LexisDaily to other GRE students, choose privacy-friendly analytics that work on static sites:
- **Zero-cookie / Privacy-first options**: **Cloudflare Web Analytics** (free, lightweight script), **Umami** (self-hostable or cloud free tier), or **Plausible**.
- **Product / Funnel event tracking**: **PostHog** (generous free tier) or **Google Analytics 4 (GA4)** for custom events.
- **Key GRE product events to track** (never send personal notes or private API keys):
  - `article_opened` (`sourceKey`, `lengthType`)
  - `article_completed` (daily goal completion rate: 2 short vs. 1 long)
  - `vocab_word_saved` (how many words users mine per article)
  - `srs_review_completed` (`mode`: `speak` vs. `type` vs. `flip`, `grade`)
  - `streak_milestone` (`3d`, `7d`, `30d`)

### c. Publishing to the Apple App Store & Google Play Store
Because LexisDaily is already built with standard HTML/CSS/JS and `manifest.json`, you have two straightforward paths to mobile stores:
1. **Capacitor (Recommended for full native features like Speech-to-Text, TTS & Push)**:
   - Wrap the static web files in an iOS/Android shell using **Capacitor** (`npx cap init`, `npx cap add ios`, `npx cap add android`).
   - Point Capacitor's `webDir` to the app root, replace web `SpeechRecognition` fallback gaps with native speech plugins if needed, and build via **Xcode** (App Store) and **Android Studio** (Play Store).
2. **PWABuilder / Trusted Web Activity (TWA — fastest for Google Play)**:
   - Add a Service Worker (`sw.js`) so the app passes full PWA installability checks.
   - Use **PWABuilder** (`pwabuilder.com`) with `https://harsha63.github.io/gre-reading-app/` to generate a signed Android `.aab` (TWA) package for Google Play.
- **Store requirements to plan for**: Apple Developer account (\$99/year), Google Play Console account (\$25 one-time), app icons (`512×512` & `1024×1024`), screenshots, and a public Privacy Policy URL.

### d. Push Notifications with Interesting Article Teasers
To nudge users with a few compelling lines from a new daily article:
1. **Add a Service Worker (`sw.js`)**: Required for browser Web Push (`Notification.requestPermission()` + `pushManager.subscribe()`).
2. **Use a free Push provider**: **OneSignal** (free web & mobile push tier) or **Firebase Cloud Messaging (FCM)** to store user push subscriptions and deliver notifications.
3. **Generate a compelling teaser hook**:
   - Extend `scripts/fetch_articles.py` to extract an intriguing 1–2 sentence hook (e.g., a surprising claim or contrast from the opening paragraphs, or a GRE word highlight from the article) and store it as `teaserLine` in `data/articles.json`.
4. **Automate daily delivery**:
   - At the end of `.github/workflows/daily-articles.yml`, whenever new articles are committed, run a small script step that calls the OneSignal/FCM REST API (using a GitHub Actions secret) to send a push notification containing the headline + `teaserLine`, deep-linking straight into `https://harsha63.github.io/gre-reading-app/?article=<id>`.

### e. Full Night Mode & Distraction-Free Reading Mode
The Article Reader already includes **Paper / Sepia / Night** themes (`theme-night`) and `A-` / `A+` font controls. Next steps to elevate the reading experience app-wide:
1. **Global Night Mode**:
   - Add a `[data-theme="dark"]` variable set in `styles.css` (dark slate background `#0F172A`, surface `#1E293B`, warm off-white text `#E2E8F0`, softened borders) applied to Today's Picks, Vocab Vault, Spaced Repetition, and Settings.
   - Respect OS preference automatically on first visit via `window.matchMedia('(prefers-color-scheme: dark)')`, with a manual Sun/Moon toggle in the header persisted to `state.settings`.
2. **Distraction-Free Reading Mode**:
   - Add a **Focus / Zen Mode** toggle inside the Reader toolbar that hides the top header, mobile bottom navigation, and article footer clutter while reading.
   - Center a narrow `62ch`–`68ch` reading column, add a thin top reading-progress bar as the user scrolls, and optionally highlight the active paragraph/sentence while dimming surrounding paragraphs.
