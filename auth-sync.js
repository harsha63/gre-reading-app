// Google SSO (Firebase Auth) + Cloud Firestore History Sync for LexisDaily

const AuthSyncService = (() => {
  const CONFIG_STORAGE_KEY = "lexisdaily_firebase_config_v1";
  const FIREBASE_VERSION = "10.14.1";

  let deps = null;
  let fbApp = null;
  let fbAuth = null;
  let fbDb = null;
  let fbModules = null;
  let currentUser = null;
  let syncTimer = null;
  let syncStatus = "local"; // "local" | "connecting" | "syncing" | "synced" | "error" | "offline"
  let lastSyncedAt = null;
  let initializedConfigHash = "";

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function init(config) {
    deps = config;
    updateAuthUi();
    // Attempt silent initialization if Firebase config already exists
    const cfg = getActiveConfig();
    if (cfg) {
      ensureFirebaseReady(cfg).catch(() => {
        setSyncStatus("offline");
      });
    }
  }

  function isValidConfig(cfg) {
    return Boolean(
      cfg &&
      typeof cfg === "object" &&
      cfg.apiKey &&
      cfg.authDomain &&
      cfg.projectId &&
      cfg.appId
    );
  }

  function getActiveConfig() {
    if (isValidConfig(window.LEXIS_FIREBASE_CONFIG)) {
      return window.LEXIS_FIREBASE_CONFIG;
    }
    try {
      const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return isValidConfig(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function parseFirebaseConfigText(rawInput) {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) return null;
    // Direct JSON attempt
    try {
      const parsed = JSON.parse(trimmed);
      if (isValidConfig(parsed)) return parsed;
    } catch (_) {
      // Try extracting JS object literal from `const firebaseConfig = { ... };`
    }

    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    const body = trimmed.slice(start, end + 1);
    const extracted = {};
    const keys = [
      "apiKey",
      "authDomain",
      "projectId",
      "storageBucket",
      "messagingSenderId",
      "appId",
      "measurementId",
    ];
    for (const k of keys) {
      const rx = new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`);
      const m = body.match(rx);
      if (m) extracted[k] = m[1].trim();
    }
    return isValidConfig(extracted) ? extracted : null;
  }

  function saveLocalConfig(cfg) {
    if (!isValidConfig(cfg)) return false;
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
    return true;
  }

  function clearLocalConfig() {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
    initializedConfigHash = "";
  }

  function setSyncStatus(status) {
    syncStatus = status;
    updateAuthUi();
  }

  async function loadFirebaseModules() {
    if (fbModules) return fbModules;
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
      import(`${base}/firebase-firestore.js`),
    ]);
    fbModules = { appMod, authMod, fsMod };
    return fbModules;
  }

  async function ensureFirebaseReady(cfg) {
    if (!isValidConfig(cfg)) return false;
    const hash = `${cfg.projectId}:${cfg.apiKey}:${cfg.appId}`;
    if (fbAuth && fbDb && initializedConfigHash === hash) {
      return true;
    }

    setSyncStatus("connecting");
    const { appMod, authMod, fsMod } = await loadFirebaseModules();
    const existing = appMod.getApps().find((a) => a.name === "lexisdaily");
    if (existing) {
      await appMod.deleteApp(existing);
    }
    fbApp = appMod.initializeApp(cfg, "lexisdaily");
    fbAuth = authMod.getAuth(fbApp);
    fbDb = fsMod.getFirestore(fbApp);
    initializedConfigHash = hash;

    // Handle redirect completion if mobile fallback was used
    try {
      await authMod.getRedirectResult(fbAuth);
    } catch (_) {
      // Ignore transient redirect errors
    }

    authMod.onAuthStateChanged(fbAuth, async (user) => {
      const previousUid = currentUser?.uid || null;
      currentUser = user || null;
      if (user) {
        if (previousUid !== user.uid) {
          await pullAndMergeFromCloud(user);
        } else {
          setSyncStatus("synced");
        }
      } else {
        setSyncStatus("local");
      }
      updateAuthUi();
    });

    return true;
  }

  // ---------- Smart Cloud + Local State Merge ----------
  function mergeStates(localState, cloudState) {
    const def = deps.defaultState();
    const local = localState || def;
    const cloud = cloudState || def;

    const readArticleIds = [...new Set([...(cloud.readArticleIds || []), ...(local.readArticleIds || [])])];
    const readSet = new Set(readArticleIds);
    const skippedArticleIds = [...new Set([...(cloud.skippedArticleIds || []), ...(local.skippedArticleIds || [])])]
      .filter((id) => !readSet.has(id));

    // Merge readHistory by id, preferring "read" over "skipped" and newer timestamp
    const histMap = new Map();
    for (const item of [...(cloud.readHistory || []), ...(local.readHistory || [])]) {
      if (!item || !item.id) continue;
      const prev = histMap.get(item.id);
      if (!prev) {
        histMap.set(item.id, item);
      } else if (prev.status !== "read" && item.status === "read") {
        histMap.set(item.id, item);
      } else if (
        prev.status === item.status &&
        String(item.completedAt || "").localeCompare(String(prev.completedAt || "")) > 0
      ) {
        histMap.set(item.id, item);
      }
    }
    const readHistory = [...histMap.values()].sort((a, b) =>
      String(b.completedAt || "").localeCompare(String(a.completedAt || ""))
    );

    // Merge dailyProgress per YYYY-MM-DD
    const dailyProgress = {};
    const allDays = new Set([
      ...Object.keys(cloud.dailyProgress || {}),
      ...Object.keys(local.dailyProgress || {}),
    ]);
    for (const day of allDays) {
      const cDay = cloud.dailyProgress?.[day];
      const lDay = local.dailyProgress?.[day];
      const artMap = new Map();
      for (const a of [...(cDay?.articles || []), ...(lDay?.articles || [])]) {
        if (a && a.id && !artMap.has(a.id)) artMap.set(a.id, a);
      }
      const articles = [...artMap.values()];
      if (articles.length) {
        const shortCount = articles.filter((a) => a.lengthType !== "long").length;
        const longCount = articles.filter((a) => a.lengthType === "long").length;
        dailyProgress[day] = {
          short: Math.max(shortCount, cDay?.short || 0, lDay?.short || 0),
          long: Math.max(longCount, cDay?.long || 0, lDay?.long || 0),
          articles,
        };
      } else {
        dailyProgress[day] = {
          short: Math.max(cDay?.short || 0, lDay?.short || 0),
          long: Math.max(cDay?.long || 0, lDay?.long || 0),
          articles: [],
        };
      }
    }

    // Merge customArticles by id
    const customMap = new Map();
    for (const a of [...(local.customArticles || []), ...(cloud.customArticles || [])]) {
      if (a && a.id && !customMap.has(a.id)) customMap.set(a.id, a);
    }
    const customArticles = [...customMap.values()].slice(0, 80);

    // Merge vocab by lowercase word
    const vocabMap = new Map();
    for (const v of [...(cloud.vocab || []), ...(local.vocab || [])]) {
      if (!v || !v.word) continue;
      const key = v.word.toLowerCase();
      const prev = vocabMap.get(key);
      if (!prev) {
        vocabMap.set(key, v);
      } else {
        const prevReps = prev.srs?.repetitions || 0;
        const currReps = v.srs?.repetitions || 0;
        const prevTime = prev.srs?.lastReviewedAt || 0;
        const currTime = v.srs?.lastReviewedAt || 0;
        if (currReps > prevReps || (currReps === prevReps && currTime > prevTime)) {
          vocabMap.set(key, v);
        }
      }
    }
    const vocab = [...vocabMap.values()].sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );

    // Merge quizHistory by attempt id
    const qhMap = new Map();
    for (const q of [...(cloud.quizHistory || []), ...(local.quizHistory || [])]) {
      if (q && q.id && !qhMap.has(q.id)) qhMap.set(q.id, q);
    }
    const quizHistory = [...qhMap.values()].sort((a, b) =>
      String(b.completedAt || "").localeCompare(String(a.completedAt || ""))
    );

    const quizCache = {
      ...(cloud.quizCache || {}),
      ...(local.quizCache || {}),
    };

    const settings = {
      ...def.settings,
      ...(cloud.settings || {}),
      ...(local.settings || {}),
      // Keep API key local-only unless already present locally
      geminiApiKey: local.settings?.geminiApiKey || "",
    };

    return {
      ...def,
      readArticleIds,
      skippedArticleIds,
      readHistory,
      dailyProgress,
      customArticles,
      vocab,
      quizHistory,
      quizCache,
      totalReviews: Math.max(cloud.totalReviews || 0, local.totalReviews || 0),
      settings,
    };
  }

  function buildCloudPayload(state) {
    // Strip geminiApiKey before pushing to cloud so sensitive keys remain device-local
    const safeSettings = { ...(state.settings || {}) };
    delete safeSettings.geminiApiKey;
    return {
      ...state,
      settings: safeSettings,
      updatedAt: new Date().toISOString(),
    };
  }

  async function pullAndMergeFromCloud(user) {
    if (!user || !fbDb || !fbModules) return;
    setSyncStatus("syncing");
    try {
      const { doc, getDoc, setDoc } = fbModules.fsMod;
      const ref = doc(fbDb, "users", user.uid, "lexisdaily", "state");
      const snap = await getDoc(ref);
      const localState = deps.getState();

      let finalState = localState;
      if (snap.exists()) {
        const cloudData = snap.data();
        finalState = mergeStates(localState, cloudData);
      }

      deps.applyStateFromCloud(finalState);
      await setDoc(ref, buildCloudPayload(finalState), { merge: true });
      lastSyncedAt = new Date();
      setSyncStatus("synced");
      deps.showToast(`Signed in as ${user.displayName || user.email} · History synced!`);
    } catch (err) {
      console.error("Cloud pull failed:", err);
      setSyncStatus("error");
      deps.showToast("Signed in, but Firestore sync failed. Check Firestore rules.");
    }
  }

  async function pushToCloudNow() {
    if (!currentUser || !fbDb || !fbModules) return;
    setSyncStatus("syncing");
    try {
      const { doc, setDoc } = fbModules.fsMod;
      const ref = doc(fbDb, "users", currentUser.uid, "lexisdaily", "state");
      await setDoc(ref, buildCloudPayload(deps.getState()), { merge: true });
      lastSyncedAt = new Date();
      setSyncStatus("synced");
    } catch (err) {
      console.error("Cloud push failed:", err);
      setSyncStatus(navigator.onLine ? "error" : "offline");
    }
  }

  function scheduleCloudSave() {
    if (!currentUser) return;
    clearTimeout(syncTimer);
    setSyncStatus("syncing");
    syncTimer = setTimeout(() => {
      pushToCloudNow();
    }, 900);
  }

  async function signInWithGoogle() {
    const cfg = getActiveConfig();
    if (!cfg) {
      openSetupModal();
      return;
    }

    try {
      await ensureFirebaseReady(cfg);
      const { GoogleAuthProvider, signInWithPopup, signInWithRedirect } = fbModules.authMod;
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });

      try {
        await signInWithPopup(fbAuth, provider);
      } catch (popupErr) {
        if (
          popupErr?.code === "auth/popup-blocked" ||
          popupErr?.code === "auth/operation-not-supported-in-this-environment"
        ) {
          await signInWithRedirect(fbAuth, provider);
        } else {
          throw popupErr;
        }
      }
    } catch (err) {
      console.error("Google sign-in error:", err);
      const code = err?.code || "";
      if (code === "auth/unauthorized-domain") {
        deps.showToast("Add this domain to Firebase Auth → Authorized domains.");
      } else if (code === "auth/popup-closed-by-user") {
        deps.showToast("Google sign-in cancelled.");
      } else {
        deps.showToast(`Sign-in error: ${err?.message || "Check Firebase config"}`);
      }
      setSyncStatus("error");
    }
  }

  async function signOutUser() {
    if (!fbAuth || !fbModules) return;
    clearTimeout(syncTimer);
    try {
      await fbModules.authMod.signOut(fbAuth);
      currentUser = null;
      setSyncStatus("local");
      deps.showToast("Signed out of Google. Local data stays in this browser.");
    } catch (_) {
      deps.showToast("Could not sign out cleanly.");
    }
  }

  function openSetupModal() {
    const modal = document.getElementById("modal-sso-setup");
    if (!modal) return;
    const cfg = getActiveConfig();
    const input = document.getElementById("sso-config-input");
    if (input) {
      input.value = cfg ? JSON.stringify(cfg, null, 2) : "";
    }
    const domainSpan = document.getElementById("sso-current-origin");
    if (domainSpan) {
      domainSpan.textContent = window.location.hostname || "localhost";
    }
    modal.classList.remove("hidden");
  }

  function updateAuthUi() {
    const headerSlot = document.getElementById("header-auth-slot");
    const syncPanel = document.getElementById("cloud-sync-panel");
    const cfg = getActiveConfig();

    if (headerSlot) {
      if (currentUser) {
        const avatar = currentUser.photoURL
          ? `<img class="auth-avatar" src="${esc(currentUser.photoURL)}" alt="" referrerpolicy="no-referrer" />`
          : `<span class="auth-avatar-fallback">${esc((currentUser.displayName || "G").charAt(0).toUpperCase())}</span>`;
        const firstName = (currentUser.displayName || currentUser.email || "Account").split(" ")[0];
        const statusDot =
          syncStatus === "synced"
            ? `<span class="sync-dot ok" title="Cloud synced"></span>`
            : syncStatus === "syncing" || syncStatus === "connecting"
            ? `<span class="sync-dot busy" title="Syncing..."></span>`
            : `<span class="sync-dot warn" title="Sync issue"></span>`;
        headerSlot.innerHTML = `
          <button type="button" class="auth-user-pill" id="btn-header-account" title="Google SSO connected · Click to manage sync">
            ${avatar}
            <span class="auth-user-name">${esc(firstName)}</span>
            ${statusDot}
          </button>
        `;
        document.getElementById("btn-header-account").onclick = () => deps?.switchView("stats");
      } else {
        headerSlot.innerHTML = `
          <button type="button" class="btn-google-signin" id="btn-header-google-signin" title="Sign in with Google to save & sync your reading and quiz history">
            <span class="g-mark" aria-hidden="true">G</span>
            <span>Sign in</span>
          </button>
        `;
        document.getElementById("btn-header-google-signin").onclick = () => signInWithGoogle();
      }
    }

    if (syncPanel) {
      if (currentUser) {
        const timeStr = lastSyncedAt ? lastSyncedAt.toLocaleTimeString() : "just now";
        const statusLabel =
          syncStatus === "synced"
            ? `✓ Synced to cloud (${timeStr})`
            : syncStatus === "syncing"
            ? "↻ Syncing history to cloud..."
            : syncStatus === "offline"
            ? "Offline — will sync when online"
            : "⚠ Sync error — check Firestore rules";
        syncPanel.innerHTML = `
          <div class="sso-signed-in-box">
            <div class="sso-profile-row">
              ${
                currentUser.photoURL
                  ? `<img class="sso-avatar-lg" src="${esc(currentUser.photoURL)}" alt="" referrerpolicy="no-referrer" />`
                  : `<div class="sso-avatar-lg fallback">${esc((currentUser.displayName || "G").charAt(0).toUpperCase())}</div>`
              }
              <div>
                <strong>${esc(currentUser.displayName || "Google User")}</strong>
                <div class="muted-small" style="margin:0">${esc(currentUser.email || "")}</div>
                <div class="sync-status-line">${esc(statusLabel)}</div>
              </div>
            </div>
            <div class="btn-row">
              <button type="button" class="btn primary" id="btn-sync-now">↻ Sync Now</button>
              <button type="button" class="btn secondary" id="btn-sso-config-edit">⚙ Firebase Config</button>
              <button type="button" class="btn danger-outline" id="btn-google-signout">Sign Out</button>
            </div>
          </div>
        `;
        document.getElementById("btn-sync-now").onclick = () => pushToCloudNow();
        document.getElementById("btn-sso-config-edit").onclick = () => openSetupModal();
        document.getElementById("btn-google-signout").onclick = () => signOutUser();
      } else {
        syncPanel.innerHTML = `
          <p class="muted-small">
            Sign in with Google SSO to automatically back up and sync your reading streak, Vocabulary Vault, and ETS quiz right/wrong history across laptop and phone.
          </p>
          <div class="btn-row">
            <button type="button" class="btn-google-signin lg" id="btn-panel-google-signin">
              <span class="g-mark" aria-hidden="true">G</span>
              <span>Sign in with Google</span>
            </button>
            <button type="button" class="btn secondary" id="btn-panel-sso-setup">
              ${cfg ? "⚙ Edit Firebase Config" : "⚙ Connect Firebase Project"}
            </button>
          </div>
          <p class="muted-small" style="margin-top:8px">
            ${
              cfg
                ? `Firebase project connected: <code>${esc(cfg.projectId)}</code>`
                : "One-time setup (free Firebase Spark tier): add your Firebase web config to enable Google SSO."
            }
          </p>
        `;
        document.getElementById("btn-panel-google-signin").onclick = () => signInWithGoogle();
        document.getElementById("btn-panel-sso-setup").onclick = () => openSetupModal();
      }
    }
  }

  return {
    init,
    signInWithGoogle,
    signOutUser,
    scheduleCloudSave,
    pushToCloudNow,
    openSetupModal,
    parseFirebaseConfigText,
    saveLocalConfig,
    clearLocalConfig,
    ensureFirebaseReady,
    getActiveConfig,
    updateAuthUi,
  };
})();
