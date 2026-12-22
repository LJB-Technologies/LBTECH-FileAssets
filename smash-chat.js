(() => {
  const SCRIPT_ID = "room-glass-chat";
  const CHAT_WS_BASE_URL = "wss://skchatworker.ljbtech.workers.dev";
  const RECONNECT_DELAY_MS = 1500;
  const PROFANITY_CDN_URL = "https://cdn.jsdelivr.net/npm/leo-profanity@1.9.0/src/index.min.js";
  const CHAT_FONT_URL = "font";
  const PFP_STORAGE_KEY = "mm_glass_chat_pfp_128_v1";
  const FIRST_TIME_STORAGE_KEY = "mm_glass_chat_first_time_done_v1";
  const LOBBY_LEVEL_ID = "tallteampunttestlobbyweb";
  const MAX_VISIBLE_MESSAGES = 4;
  const POLL_INTERVAL_MS = 750;
  // Keep ephemeral messages briefly (~3.5s) so other clients polling every 750ms
  // reliably fetch them before cleanup deletes them.
  const MESSAGE_TTL_MS = 15000;

  // Prevent duplicate initialization if injected more than once
  if (window.__roomGlassChatInstance) {
    return;
  }

  const DEFAULT_PFP = `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
      <rect width="128" height="128" fill="#1e2229"/>
      <circle cx="64" cy="48" r="22" fill="#9ca3af"/>
      <path d="M24 114c4-22 22-34 40-34s36 12 40 34" fill="#9ca3af"/>
    </svg>`
  )}`;

  let enabled = false;
  let initialized = false;
  let nickname = "Player";
  let skid = "";
  let currentRoom = "";
  let manualRoomOverride = false;
  let currentLevelId = "";
  let inLobby = false;
  let chatHidden = false;
  let composerOpen = false;
  let modalOpen = false;
  let userPfp = loadSavedPfp();
  let profanityScriptLoading = false;

  let ws = null;
  let wsRoom = "";
  let reconnectTimer = null;
  let manualSocketClose = false;
  const seenMessageIds = new Set();
  const renderedMessages = [];
  const localExpiryTimers = new Set();

  let styleEl = null;
  let rootEl = null;
  let stackEl = null;
  let composerEl = null;
  let inputEl = null;
  let sendBtnEl = null;
  let fileInputEl = null;
  let pfpPreviewEl = null;
  let roomBadgeEl = null;
  let roomInputEl = null;
  let roomJoinBtnEl = null;
  let closeChatBtnEl = null;
  let disableChatBtnEl = null;
  let disabledBannerEl = null;
  let modalBackdropEl = null;

  let origConsole = null;
  let consoleHooked = false;

  function hasCompletedFirstTime() {
    try {
      return localStorage.getItem(FIRST_TIME_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function markFirstTimeCompleted() {
    try {
      localStorage.setItem(FIRST_TIME_STORAGE_KEY, "1");
    } catch {
      // Ignore storage errors
    }
  }

  function loadSavedPfp() {
    try {
      const saved = localStorage.getItem(PFP_STORAGE_KEY);
      return saved && saved.startsWith("data:image/") ? saved : DEFAULT_PFP;
    } catch {
      return DEFAULT_PFP;
    }
  }

  function savePfp(dataUrl) {
    userPfp = dataUrl;
    try {
      localStorage.setItem(PFP_STORAGE_KEY, dataUrl);
    } catch {
      // Ignore storage errors
    }
    if (pfpPreviewEl) {
      pfpPreviewEl.src = userPfp;
    }
    for (const item of renderedMessages) {
      if (item.isSelf && item.avatarEl) {
        item.avatarEl.src = userPfp;
      }
    }
  }

  function resizeImageTo128(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Failed reading image file"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Invalid image file"));
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = 128;
          canvas.height = 128;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("Canvas context unavailable"));
            return;
          }

          const srcW = img.naturalWidth || img.width;
          const srcH = img.naturalHeight || img.height;
          const side = Math.min(srcW, srcH);
          const sx = (srcW - side) * 0.5;
          const sy = (srcH - side) * 0.5;

          ctx.clearRect(0, 0, 128, 128);
          ctx.drawImage(img, sx, sy, side, side, 0, 0, 128, 128);
          resolve(canvas.toDataURL("image/jpeg", 0.85));
        };
        img.src = String(reader.result || "");
      };
      reader.readAsDataURL(file);
    });
  }

  function getProfanityLib() {
    return (
      window.LeoProfanity ||
      window.leoProfanity ||
      (window.leoProfanity && window.leoProfanity.default) ||
      null
    );
  }

  function ensureProfanityLibrary() {
    if (getProfanityLib() || profanityScriptLoading) return;
    if (document.querySelector('script[data-mm-gc-profanity="1"]')) return;

    profanityScriptLoading = true;
    const s = document.createElement("script");
    s.src = PROFANITY_CDN_URL;
    s.async = true;
    s.dataset.mmGcProfanity = "1";
    s.onload = () => {
      profanityScriptLoading = false;
    };
    s.onerror = () => {
      profanityScriptLoading = false;
      origConsole?.warn?.("[RoomGlassChat] Failed to load profanity filter from CDN.");
    };
    (document.head || document.documentElement).appendChild(s);
  }

  // Profanity filter adapter using leo-profanity (loaded from CDN or local global)
  function censorText(rawText) {
    const text = String(rawText ?? "");
    if (!text) return "";

    try {
      const leo = getProfanityLib();
      if (leo && typeof leo.clean === "function") {
        return leo.clean(text, "*");
      }

      const BadWordsCtor = window.BadWordsFilter || window.Filter;
      if (typeof BadWordsCtor === "function") {
        if (!window.__mmGcBadWordsInstance) {
          window.__mmGcBadWordsInstance = new BadWordsCtor({ placeHolder: "*" });
        }
        if (typeof window.__mmGcBadWordsInstance.clean === "function") {
          return window.__mmGcBadWordsInstance.clean(text);
        }
      }

      const pf = window.ProfanityFilter;
      if (pf && typeof pf.clean === "function") {
        return pf.clean(text);
      }

      if (typeof window.censorText === "function" && window.censorText !== censorText) {
        return String(window.censorText(text));
      }
    } catch {
      // Fall through if library throws
    }

    ensureProfanityLibrary();
    return text;
  }

  function isTypingTarget(target) {
    if (!target) return false;
    if (target === inputEl || target === roomInputEl) return true;
    const tag = target.tagName;
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target.isContentEditable
    );
  }

  function isComposerControl(target) {
    if (!target || typeof target.closest !== "function") return false;
    return Boolean(target.closest("#mm-gc-composer"));
  }

  function isHeaderControl(target) {
    if (!target || typeof target.closest !== "function") return false;
    return Boolean(target.closest("#mm-gc-header"));
  }

  function formatLogLine(args) {
    return args
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          try {
            return JSON.stringify(item);
          } catch {
            return String(item);
          }
        }
        return String(item ?? "");
      })
      .join(" ");
  }

  function clearLocalExpiryTimers() {
    for (const timer of localExpiryTimers) {
      clearTimeout(timer);
    }
    localExpiryTimers.clear();
  }

  function clearRoomHistory() {
    seenMessageIds.clear();
    clearLocalExpiryTimers();
    while (renderedMessages.length > 0) {
      const item = renderedMessages.shift();
      item?.el?.remove();
    }
  }

  function extractRoomId(rawRoomValue) {
    // Log lines may append metadata after the room name, e.g.:
    // "us671819, playerCount=2, actorNumber=2, isMasterClient=False"
    const beforeComma = String(rawRoomValue || "").split(",")[0].trim();
    const beforeSpace = beforeComma.split(/\s+/)[0].trim();
    return beforeSpace.replace(/[.$#\[\]\/]/g, "_");
  }

  function canConnectSocket() {
    return Boolean(enabled && currentRoom && (!inLobby || manualRoomOverride));
  }

  function setCurrentRoom(roomName, options = {}) {
    const cleanRoom = extractRoomId(roomName);
    if (!cleanRoom) return;

    const isManual = Boolean(options.manual);
    const roomChanged = cleanRoom !== currentRoom;
    manualRoomOverride = isManual;

    if (roomInputEl && document.activeElement !== roomInputEl) {
      roomInputEl.value = cleanRoom;
    }

    if (!roomChanged && ws && wsRoom === cleanRoom && ws.readyState === WebSocket.OPEN) {
      updateRoomBadge();
      return;
    }

    currentRoom = cleanRoom;
    clearRoomHistory();
    updateRoomBadge();

    if (canConnectSocket()) {
      connectRoomSocket();
    } else {
      disconnectRoomSocket(true);
    }
  }

  function submitManualRoomCode() {
    if (!roomInputEl) return;
    const rawCode = roomInputEl.value.trim();
    if (!rawCode) return;

    chatHidden = false;
    if (!enabled) {
      if (hasCompletedFirstTime()) {
        enableChat();
      } else {
        openRulesModal();
      }
    }

    setCurrentRoom(rawCode, { manual: true });
    syncVisibilityStateUI();
    if (enabled) {
      connectRoomSocket();
    }
    roomInputEl.blur();
  }

  function setCurrentLevelId(rawLevelId) {
    const cleanLevel = String(rawLevelId || "").trim();
    if (!cleanLevel) return;
    const normalized = cleanLevel.toLowerCase();
    const nextInLobby = normalized === LOBBY_LEVEL_ID;
    const changed = cleanLevel !== currentLevelId || nextInLobby !== inLobby;

    currentLevelId = cleanLevel;
    inLobby = nextInLobby;

    if (changed) {
      if (!inLobby) {
        manualRoomOverride = false;
      }
      syncVisibilityStateUI();
      if (inLobby && !manualRoomOverride) {
        closeComposer();
        disconnectRoomSocket(true);
      } else if (canConnectSocket()) {
        connectRoomSocket();
      }
    }
  }

  function handleGameLog(args) {
    const line = formatLogLine(args);

    const nickMatch = line.match(/OnUserDataUpdated\s+Nickname:\s*([^\r\n,]+)/i);
    if (nickMatch && nickMatch[1]) {
      nickname = nickMatch[1].trim() || "Player";
    }

    const skidMatch = line.match(/Connecting to Photon for userId:\s*([^\s,\r\n]+)/i);
    if (skidMatch && skidMatch[1]) {
      skid = skidMatch[1].trim();
    }

    const roomMatch = line.match(/\[RoomDebug\]\s*OnJoinedRoom:\s*name=([^\r\n]+)/i);
    if (roomMatch && roomMatch[1]) {
      setCurrentRoom(roomMatch[1].trim(), { manual: false });
    }

    const levelMatch =
      line.match(/\blevel\s*id\s*[:=]\s*["']?([a-z0-9_-]+)/i) ||
      line.match(/\blevelId\s*[:=]\s*["']?([a-z0-9_-]+)/i) ||
      line.match(/tallteampunttestlobbyweb/i);
    if (levelMatch) {
      const value = levelMatch[1] || LOBBY_LEVEL_ID;
      setCurrentLevelId(value);
    }
  }

  function hookConsole() {
    if (consoleHooked) return;
    consoleHooked = true;

    origConsole = {
      log: console.log.bind(console),
      info: console.info.bind(console),
      warn: console.warn.bind(console),
      error: console.error.bind(console),
    };

    for (const method of ["log", "info", "warn", "error"]) {
      console[method] = (...args) => {
        origConsole[method](...args);
        try {
          handleGameLog(args);
        } catch {
          // Never break host logs
        }
      };
    }
  }

  function getRoomWsUrl(roomId) {
    const safeRoom = encodeURIComponent(extractRoomId(roomId));
    const base = CHAT_WS_BASE_URL.replace(/\/+$/, "");
    return `${base}/room/${safeRoom}`;
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function disconnectRoomSocket(permanent = false) {
    clearReconnectTimer();
    manualSocketClose = Boolean(permanent);
    wsRoom = "";
    if (ws) {
      const activeWs = ws;
      ws = null;
      activeWs.onopen = null;
      activeWs.onmessage = null;
      activeWs.onerror = null;
      activeWs.onclose = null;
      try {
        activeWs.close(1000, "Client disconnect");
      } catch {
        // Ignore close errors
      }
    }
  }

  function scheduleReconnect() {
    if (manualSocketClose || !canConnectSocket()) return;
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectRoomSocket();
    }, RECONNECT_DELAY_MS);
  }

  function scheduleBubbleFade(row) {
    if (!row || MESSAGE_TTL_MS <= 0) return;
    const timer = setTimeout(() => {
      localExpiryTimers.delete(timer);
      if (!row.isConnected) return;
      row.classList.add("mm-gc-exit");
      setTimeout(() => {
        row.remove();
      }, 190);
    }, MESSAGE_TTL_MS);
    localExpiryTimers.add(timer);
  }

  function handleIncomingSocketEvent(rawData) {
    let data = null;
    try {
      data = JSON.parse(String(rawData || ""));
    } catch {
      return;
    }
    if (!data || data.type !== "message" || typeof data.text !== "string") return;

    const id = String(data.id || `${Date.now()}-${Math.random()}`);
    if (seenMessageIds.has(id)) return;
    seenMessageIds.add(id);

    const msgSkid = String(data.skid || "");
    const isSelf = Boolean(skid && msgSkid && msgSkid === skid);
    const row = appendMessageToStack({
      id,
      sender: censorText(String(data.sender || "Player")),
      skid: msgSkid,
      text: censorText(String(data.text || "")),
      pfp: isSelf
        ? userPfp || DEFAULT_PFP
        : typeof data.pfp === "string" && data.pfp.startsWith("data:image/")
          ? data.pfp
          : DEFAULT_PFP,
      isSelf,
    });
    scheduleBubbleFade(row);
  }

  function connectRoomSocket() {
    if (!canConnectSocket()) return;
    const targetRoom = currentRoom;

    if (ws && wsRoom === targetRoom && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    disconnectRoomSocket(false);
    manualSocketClose = false;
    wsRoom = targetRoom;

    let socket = null;
    try {
      socket = new WebSocket(getRoomWsUrl(targetRoom));
    } catch (err) {
      origConsole?.warn?.("[RoomGlassChat] WebSocket create error:", err);
      scheduleReconnect();
      return;
    }

    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      clearReconnectTimer();
    };

    socket.onmessage = (event) => {
      if (ws !== socket) return;
      handleIncomingSocketEvent(event.data);
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      origConsole?.warn?.(`[RoomGlassChat] WebSocket error in room "${targetRoom}"`);
    };

    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        wsRoom = "";
      }
      if (!manualSocketClose && canConnectSocket() && currentRoom === targetRoom) {
        scheduleReconnect();
      }
    };
  }

  async function sendChatMessage(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed || !enabled) return;

    if (!currentRoom) {
      origConsole?.warn?.("[RoomGlassChat] Cannot send: enter a room code or wait for [RoomDebug] OnJoinedRoom.");
      return;
    }

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectRoomSocket();
      origConsole?.warn?.("[RoomGlassChat] WebSocket not connected yet; reconnecting.");
      return;
    }

    const censoredText = censorText(trimmed.slice(0, 220));
    const payload = {
      sender: censorText(nickname || "Player"),
      skid: skid || "",
      text: censoredText,
      pfp: userPfp || DEFAULT_PFP,
    };

    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      origConsole?.warn?.("[RoomGlassChat] WebSocket send error:", err);
    }
  }

  function animateExistingMessagesUp(newEl) {
    const prevTops = new Map();
    for (const item of renderedMessages) {
      prevTops.set(item.el, item.el.getBoundingClientRect().top);
    }

    stackEl.appendChild(newEl);

    for (const item of renderedMessages) {
      const oldTop = prevTops.get(item.el);
      if (oldTop === undefined) continue;
      const newTop = item.el.getBoundingClientRect().top;
      const deltaY = oldTop - newTop;
      if (Math.abs(deltaY) > 0.5) {
        item.el.style.transition = "none";
        item.el.style.transform = `translateY(${deltaY}px)`;
        requestAnimationFrame(() => {
          item.el.style.transition =
            "transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease";
          item.el.style.transform = "translateY(0px)";
        });
      }
    }

    requestAnimationFrame(() => {
      newEl.classList.add("mm-gc-pop");
    });
  }

  function appendMessageToStack(msg) {
    if (!stackEl) return;

    const row = document.createElement("div");
    row.className = "mm-gc-msg";

    const avatar = document.createElement("img");
    avatar.className = "mm-gc-pfp";
    avatar.width = 128;
    avatar.height = 128;
    avatar.alt = msg.sender;
    avatar.src = msg.pfp || DEFAULT_PFP;

    const body = document.createElement("div");
    body.className = "mm-gc-body";

    const author = document.createElement("div");
    author.className = "mm-gc-author";
    author.textContent = msg.sender;

    const content = document.createElement("div");
    content.className = "mm-gc-text";
    content.textContent = msg.text;

    body.appendChild(author);
    body.appendChild(content);

    row.appendChild(avatar);
    row.appendChild(body);

    animateExistingMessagesUp(row);
    renderedMessages.push({ ...msg, el: row, avatarEl: avatar });

    while (renderedMessages.length > MAX_VISIBLE_MESSAGES) {
      const oldest = renderedMessages.shift();
      if (!oldest || !oldest.el) continue;
      const topEl = oldest.el;
      topEl.classList.add("mm-gc-exit");
      setTimeout(() => {
        topEl.remove();
      }, 190);
    }
    return row;
  }

  function updateRoomBadge() {
    if (!roomBadgeEl) return;
    roomBadgeEl.textContent = currentRoom ? `ROOM ${currentRoom}` : "NO ROOM";
  }

  function isChatOverlayVisible() {
    if (!rootEl) return false;
    if (chatHidden) return false;
    if (inLobby && !manualRoomOverride) return false;
    return rootEl.style.display !== "none";
  }

  function showChatOverlay() {
    chatHidden = false;
    if (inLobby && currentRoom) {
      manualRoomOverride = true;
    }
    syncVisibilityStateUI();
    if (enabled && currentRoom) {
      connectRoomSocket();
    }
  }

  function hideChatOverlay() {
    chatHidden = true;
    closeComposer();
    if (roomInputEl && document.activeElement === roomInputEl) {
      roomInputEl.blur();
    }
    syncVisibilityStateUI();
  }

  function syncVisibilityStateUI() {
    if (!rootEl) return;

    if (chatHidden || (inLobby && !manualRoomOverride)) {
      rootEl.style.display = "none";
      return;
    }

    rootEl.style.display = "flex";

    if (enabled) {
      rootEl.classList.remove("mm-gc-disabled");
      if (disabledBannerEl) disabledBannerEl.style.display = "none";
      if (roomBadgeEl?.parentElement) roomBadgeEl.parentElement.style.display = "flex";
      if (stackEl) stackEl.style.display = "flex";
    } else {
      rootEl.classList.add("mm-gc-disabled");
      closeComposer();
      if (disabledBannerEl) disabledBannerEl.style.display = "inline-flex";
      if (roomBadgeEl?.parentElement) roomBadgeEl.parentElement.style.display = "none";
      if (stackEl) stackEl.style.display = "none";
    }
  }

  function openRulesModal() {
    if (!modalBackdropEl) return;
    modalOpen = true;
    modalBackdropEl.classList.add("mm-gc-modal-open");
  }

  function closeRulesModal() {
    modalOpen = false;
    if (modalBackdropEl) {
      modalBackdropEl.classList.remove("mm-gc-modal-open");
    }
  }

  function focusChatInput() {
    if (!inputEl) return;
    inputEl.disabled = false;
    inputEl.readOnly = false;
    if (document.activeElement !== inputEl) {
      inputEl.focus({ preventScroll: true });
    }
  }

  function openComposer() {
    if (!enabled || chatHidden || (inLobby && !manualRoomOverride) || !composerEl || !inputEl) return;
    composerOpen = true;
    composerEl.classList.add("mm-gc-open");
    inputEl.value = "";
    focusChatInput();
    requestAnimationFrame(() => {
      if (composerOpen) focusChatInput();
    });
  }

  function closeComposer() {
    composerOpen = false;
    if (composerEl) {
      composerEl.classList.remove("mm-gc-open");
    }
    if (inputEl && document.activeElement === inputEl) {
      inputEl.blur();
    }
  }

  async function submitCurrentInput() {
    if (!inputEl) return;
    const msgText = inputEl.value;
    inputEl.value = "";
    closeComposer();
    await sendChatMessage(msgText);
  }

  function insertCharAtSelection(el, charStr) {
    const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
    const maxLen = el.maxLength > 0 ? el.maxLength : 220;
    const nextVal = el.value.slice(0, start) + charStr + el.value.slice(end);
    if (nextVal.length <= maxLen) {
      el.value = nextVal;
      const pos = start + charStr.length;
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        // Ignore selection errors
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function handleBackspaceAtSelection(el) {
    const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
    if (start !== end) {
      el.value = el.value.slice(0, start) + el.value.slice(end);
      try {
        el.setSelectionRange(start, start);
      } catch {
        // Ignore selection errors
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (start > 0) {
      el.value = el.value.slice(0, start - 1) + el.value.slice(end);
      try {
        el.setSelectionRange(start - 1, start - 1);
      } catch {
        // Ignore selection errors
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function handleDeleteAtSelection(el) {
    const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
    if (start !== end) {
      el.value = el.value.slice(0, start) + el.value.slice(end);
      try {
        el.setSelectionRange(start, start);
      } catch {
        // Ignore selection errors
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (start < el.value.length) {
      el.value = el.value.slice(0, start) + el.value.slice(start + 1);
      try {
        el.setSelectionRange(start, start);
      } catch {
        // Ignore selection errors
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function moveCaret(el, delta) {
    const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
    const nextPos = Math.max(0, Math.min(el.value.length, start + delta));
    try {
      el.setSelectionRange(nextPos, nextPos);
    } catch {
      // Ignore selection errors
    }
  }

  function processComposerKeyDown(e) {
    if (!inputEl) return;
    if (e.__mmGcHandled) return;
    e.__mmGcHandled = true;

    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      submitCurrentInput();
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeComposer();
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) {
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    if (e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      focusChatInput();
      handleBackspaceAtSelection(inputEl);
      return;
    }

    if (e.key === "Delete") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      focusChatInput();
      handleDeleteAtSelection(inputEl);
      return;
    }

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      focusChatInput();
      moveCaret(inputEl, -1);
      return;
    }

    if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      focusChatInput();
      moveCaret(inputEl, 1);
      return;
    }

    if (typeof e.key === "string" && e.key.length === 1) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      focusChatInput();
      insertCharAtSelection(inputEl, e.key);
      return;
    }

    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function resolveFontUrl() {
    if (typeof window.__roomGlassChatFontUrl === "string" && window.__roomGlassChatFontUrl.trim()) {
      return window.__roomGlassChatFontUrl.trim();
    }
    try {
      const currentScript = document.currentScript;
      if (currentScript && currentScript.src) {
        return new URL(CHAT_FONT_URL, currentScript.src).href;
      }
    } catch {
      // Fall back to relative path
    }
    return CHAT_FONT_URL;
  }

  function injectStyles() {
    if (styleEl) return;
    styleEl = document.createElement("style");
    styleEl.id = "mm-glass-chat-style";
    const resolvedFontUrl = resolveFontUrl();
    styleEl.textContent = `
      @font-face {
        font-family: "MMGlassChatFont";
        src: url("${resolvedFontUrl}") format("truetype");
        font-display: swap;
      }
      #mm-glass-chat {
        position: fixed;
        bottom: 8px;
        left: 8px;
        width: 453.3px;
        max-width: calc(100vw - 16px);
        display: flex;
        flex-direction: column;
        gap: 9.3px;
        z-index: 2147483641;
        pointer-events: none;
        font-family: "MMGlassChatFont", system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        transition: transform 0.2s ease;
      }
      body:has(#mm-panel.mm-open) #mm-glass-chat {
        transform: translateY(-90px);
      }
      #mm-gc-header {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 5.3px 9.3px;
        border-radius: 999px;
        background: rgba(20, 22, 26, 0.28);
        border: 0.3px solid rgba(255, 255, 255, 0.22);
        backdrop-filter: blur(4.7px);
        -webkit-backdrop-filter: blur(4.7px);
        box-shadow: 0 2px 6.7px rgba(0, 0, 0, 0.45);
        color: rgba(255, 255, 255, 0.92);
        font-size: 13.3px;
        font-weight: 700;
        letter-spacing: 0.5px;
        text-transform: uppercase;
        text-shadow:
          0 0.7px 2px rgba(0, 0, 0, 0.95),
          0 0 0.7px rgba(0, 0, 0, 1);
        -webkit-text-stroke: 0.1px rgba(0, 0, 0, 0.85);
        width: fit-content;
        max-width: 100%;
        pointer-events: auto;
      }
      #mm-gc-room-input {
        width: 96px;
        padding: 2px 7px;
        border-radius: 999px;
        border: 0.7px solid rgba(255, 255, 255, 0.32);
        background: rgba(0, 0, 0, 0.35);
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        font-family: inherit;
        text-transform: uppercase;
        outline: none;
        pointer-events: auto;
      }
      #mm-gc-room-input::placeholder {
        color: rgba(255, 255, 255, 0.62);
      }
      #mm-gc-join-btn,
      #mm-gc-disable-btn,
      #mm-gc-close-btn {
        padding: 2px 6.7px;
        border-radius: 333px;
        border: 0.7px solid rgba(255, 255, 255, 0.35);
        background: #066acd;
        color: #ffffff;
        font-size: 8.7px;
        font-weight: 800;
        letter-spacing: 0.2px;
        text-transform: uppercase;
        cursor: pointer;
        pointer-events: auto;
        text-shadow: none;
        -webkit-text-stroke: 0;
      }
      #mm-gc-join-btn:hover,
      #mm-gc-disable-btn:hover,
      #mm-gc-close-btn:hover {
        background: #1b88f0;
      }
      #mm-gc-close-btn {
        background: rgba(185, 28, 28, 0.85);
        padding: 2px 7px;
        font-size: 10px;
        line-height: 1.1;
      }
      #mm-gc-close-btn:hover {
        background: rgba(220, 38, 38, 0.95);
      }
      #mm-gc-disabled-btn {
        display: none;
        align-items: center;
        gap: 6.7px;
        padding: 6.7px 12px;
        border-radius: 333px;
        background: #1b88f0;
        border: 2px solid #1b88f0;
        box-shadow: 0 4px 13.3px rgba(0, 0, 0, 0.5), inset 0 1.3px 0 rgba(255, 255, 255, 0.28);
        color: #ffffff;
        font-size: 13.3px;
        font-weight: 800;
        letter-spacing: 0.2px;
        text-transform: uppercase;
        text-shadow: 0 0.7px 1.3px rgba(0, 0, 0, 0.45);
        cursor: pointer;
        pointer-events: auto;
        width: fit-content;
      }
      #mm-gc-disabled-btn:hover {
        background: #066acd;
      }
      #mm-gc-stack {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mm-gc-msg {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 9.3px 13.3px;
        border-radius: 16px;
        background: rgba(20, 22, 26, 0.26);
        border: 0.3px solid rgba(255, 255, 255, 0.22);
        backdrop-filter: blur(4.7px);
        -webkit-backdrop-filter: blur(4.7px);
        box-shadow: 0 2.7px 8.7px rgba(0, 0, 0, 0.48);
        color: rgba(255, 255, 255, 0.98);
        opacity: 0;
        transform: scale(0.84) translateY(4.7px);
        transform-origin: left bottom;
        transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease;
      }
      .mm-gc-msg.mm-gc-pop {
        opacity: 1;
        animation: mmBubblePop 300ms cubic-bezier(0.34, 1.56, 0.64, 1) forwards;
      }
      .mm-gc-msg.mm-gc-exit {
        opacity: 0 !important;
        transform: translateY(-4.7px) scale(0.95) !important;
        transition: transform 180ms ease, opacity 180ms ease !important;
      }
      @keyframes mmBubblePop {
        0% {
          opacity: 0;
          transform: scale(0.78) translateY(4.7px);
        }
        65% {
          opacity: 1;
          transform: scale(1.04) translateY(-0.7px);
        }
        100% {
          opacity: 1;
          transform: scale(1) translateY(0);
        }
      }
      .mm-gc-pfp {
        width: 40px;
        height: 40px;
        border-radius: 50%;
        object-fit: cover;
        flex-shrink: 0;
        border: 0.7px solid rgba(255, 255, 255, 0.34);
        box-shadow: 0 1px 3.3px rgba(0, 0, 0, 0.75);
        background: rgba(255, 255, 255, 0.08);
      }
      .mm-gc-body {
        min-width: 0;
        flex: 1;
      }
      .mm-gc-author {
        font-size: 14px;
        font-weight: 700;
        color: rgba(255, 255, 255, 0.88);
        line-height: 1.2;
        margin-bottom: 2.7px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-shadow:
          0 0.7px 2px rgba(0, 0, 0, 0.95),
          0 0 0.7px rgba(0, 0, 0, 1);
        -webkit-text-stroke: 0.1px rgba(0, 0, 0, 0.9);
      }
      .mm-gc-text {
        font-size: 16.7px;
        font-weight: 500;
        color: rgba(255, 255, 255, 1);
        line-height: 1.28;
        word-break: break-word;
        text-shadow:
          0 0.7px 2.7px rgba(0, 0, 0, 0.98),
          0 0 1px rgba(0, 0, 0, 1);
        -webkit-text-stroke: 0.2px rgba(0, 0, 0, 0.92);
      }
      #mm-gc-composer {
        display: none;
        align-items: center;
        gap: 8px;
        padding: 8px 10.7px;
        border-radius: 14.7px;
        background: rgba(20, 22, 26, 0.32);
        border: 0.3px solid rgba(255, 255, 255, 0.28);
        backdrop-filter: blur(5.3px);
        -webkit-backdrop-filter: blur(5.3px);
        box-shadow: 0 3.3px 10px rgba(0, 0, 0, 0.55);
        pointer-events: auto;
      }
      #mm-gc-composer.mm-gc-open {
        display: flex;
      }
      #mm-gc-pfp-btn,
      #mm-gc-send-btn {
        display: inline-flex;
        align-items: center;
        gap: 6.7px;
        padding: 5.3px 9.3px;
        border-radius: 10.7px;
        border: 0.7px solid rgba(255, 255, 255, 0.26);
        background: rgba(255, 255, 255, 0.12);
        color: rgba(255, 255, 255, 0.96);
        font-size: 13.3px;
        font-weight: 600;
        text-shadow:
          0 0.7px 1.7px rgba(0, 0, 0, 0.95),
          0 0 0.7px rgba(0, 0, 0, 1);
        cursor: pointer;
        flex-shrink: 0;
      }
      #mm-gc-pfp-btn:hover,
      #mm-gc-send-btn:hover {
        background: rgba(255, 255, 255, 0.22);
      }
      #mm-gc-pfp-preview {
        width: 26.7px;
        height: 26.7px;
        border-radius: 50%;
        object-fit: cover;
        border: 0.5px solid rgba(255, 255, 255, 0.36);
        box-shadow: 0 0.7px 2px rgba(0, 0, 0, 0.75);
      }
      #mm-gc-input {
        flex: 1;
        min-width: 0;
        border: none;
        outline: none;
        background: transparent;
        color: rgba(255, 255, 255, 1);
        font-size: 16px;
        font-weight: 500;
        font-family: inherit;
        text-shadow:
          0 0.7px 2.3px rgba(0, 0, 0, 0.98),
          0 0 0.7px rgba(0, 0, 0, 1);
        -webkit-text-stroke: 0.1px rgba(0, 0, 0, 0.9);
        user-select: text;
        -webkit-user-select: text;
      }
      #mm-gc-input::placeholder {
        color: rgba(255, 255, 255, 0.68);
        text-shadow:
          0 0.7px 2px rgba(0, 0, 0, 0.95),
          0 0 0.7px rgba(0, 0, 0, 1);
      }
      #mm-gc-modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(6, 12, 24, 0.72);
        backdrop-filter: blur(2px);
        -webkit-backdrop-filter: blur(2px);
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        padding: 6.7px;
        pointer-events: auto;
        font-family: "MMGlassChatFont", system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      }
      #mm-gc-modal-backdrop.mm-gc-modal-open {
        display: flex;
      }
      #mm-gc-modal-card {
        width: 560px;
        max-width: 95vw;
        max-height: 92vh;
        overflow-y: auto;
        background: #1b88f0;
        border: 4px solid #1b88f0;
        border-radius: 26px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65), inset 0 3px 0 rgba(255, 255, 255, 0.25);
        padding: 26px 28px;
        color: #ffffff;
        display: flex;
        flex-direction: column;
        gap: 18px;
      }
      #mm-gc-modal-title {
        margin: 0;
        font-size: 30px;
        font-weight: 900;
        letter-spacing: 0.6px;
        text-transform: uppercase;
        text-shadow: 0 1px 0 rgba(0, 0, 0, 0.35);
      }
      #mm-gc-modal-body {
        margin: 0;
        font-size: 17px;
        line-height: 1.55;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.97);
        text-shadow: 0 0.3px 0.7px rgba(0, 0, 0, 0.35);
      }
      #mm-gc-modal-actions {
        display: flex;
        gap: 12px;
        justify-content: flex-end;
        flex-wrap: wrap;
      }
      .mm-gc-modal-btn {
        background: #066acd;
        color: #ffffff;
        border: 2px solid rgba(255, 255, 255, 0.32);
        border-radius: 14px;
        padding: 12px 22px;
        font-size: 17px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        cursor: pointer;
        box-shadow: 0 5px 0 rgba(0, 0, 0, 0.28);
      }
      .mm-gc-modal-btn:hover {
        filter: brightness(1.08);
      }
      .mm-gc-modal-btn:active {
        transform: translateY(0.7px);
        box-shadow: 0 1px 0 rgba(0, 0, 0, 0.28);
      }
    `;
    document.head.appendChild(styleEl);
  }

  function buildModalUI() {
    if (modalBackdropEl) return;

    modalBackdropEl = document.createElement("div");
    modalBackdropEl.id = "mm-gc-modal-backdrop";

    const card = document.createElement("div");
    card.id = "mm-gc-modal-card";

    const title = document.createElement("h2");
    title.id = "mm-gc-modal-title";
    title.textContent = "Rules for 13+ Game Chat";

    const body = document.createElement("p");
    body.id = "mm-gc-modal-body";
    body.textContent =
      "You should enable the room glass chat only if you are 13 years of age or older. " +
      "Because messages in this chat are relayed live between players in your current room, " +
      "it could contain strong language, mature jokes, heated arguments, spoilers, links, or " +
      "unmoderated user-generated content that may not be suitable for younger players. " +
      "Although a local profanity filter attempts to censor known bad words with asterisks, " +
      "automated filters are never perfect and bypasses or slurs may occasionally slip through. " +
      "By enabling chat, you agree to treat other players respectfully, avoid sharing personal " +
      "information, and accept responsibility for what you read and send.";

    const actions = document.createElement("div");
    actions.id = "mm-gc-modal-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "mm-gc-modal-btn";
    cancelBtn.textContent = "Keep Disabled";
    cancelBtn.addEventListener("click", () => {
      closeRulesModal();
    });

    const enableBtn = document.createElement("button");
    enableBtn.type = "button";
    enableBtn.className = "mm-gc-modal-btn";
    enableBtn.textContent = "I Am 13+ â€” Enable Chat";
    enableBtn.addEventListener("click", () => {
      markFirstTimeCompleted();
      closeRulesModal();
      enableChat();
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(enableBtn);

    card.appendChild(title);
    card.appendChild(body);
    card.appendChild(actions);

    modalBackdropEl.appendChild(card);
    modalBackdropEl.addEventListener("click", (e) => {
      if (e.target === modalBackdropEl) {
        closeRulesModal();
      }
    });

    document.body.appendChild(modalBackdropEl);
  }

  function buildUI() {
    if (rootEl) return;
    injectStyles();
    buildModalUI();

    rootEl = document.createElement("div");
    rootEl.id = "mm-glass-chat";

    disabledBannerEl = document.createElement("button");
    disabledBannerEl.type = "button";
    disabledBannerEl.id = "mm-gc-disabled-btn";
    disabledBannerEl.textContent = "Chat Disabled";
    disabledBannerEl.addEventListener("click", (e) => {
      e.stopPropagation();
      openRulesModal();
    });

    const headerEl = document.createElement("div");
    headerEl.id = "mm-gc-header";
    roomBadgeEl = document.createElement("span");
    updateRoomBadge();

    roomInputEl = document.createElement("input");
    roomInputEl.type = "text";
    roomInputEl.id = "mm-gc-room-input";
    roomInputEl.placeholder = "Room code";
    roomInputEl.maxLength = 48;
    roomInputEl.autocomplete = "off";
    roomInputEl.spellcheck = false;

    const isolateRoomKey = (e) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.type === "keydown") {
        if (e.key === "Enter") {
          e.preventDefault();
          submitManualRoomCode();
        } else if (e.key === "Escape") {
          e.preventDefault();
          roomInputEl.blur();
        }
      }
    };
    roomInputEl.addEventListener("keydown", isolateRoomKey, true);
    roomInputEl.addEventListener("keypress", isolateRoomKey, true);
    roomInputEl.addEventListener("keyup", isolateRoomKey, true);

    roomJoinBtnEl = document.createElement("button");
    roomJoinBtnEl.type = "button";
    roomJoinBtnEl.id = "mm-gc-join-btn";
    roomJoinBtnEl.textContent = "Join";
    roomJoinBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      submitManualRoomCode();
    });

    disableChatBtnEl = document.createElement("button");
    disableChatBtnEl.type = "button";
    disableChatBtnEl.id = "mm-gc-disable-btn";
    disableChatBtnEl.title = "Disable chat";
    disableChatBtnEl.textContent = "Disable";
    disableChatBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      disableChat();
    });

    closeChatBtnEl = document.createElement("button");
    closeChatBtnEl.type = "button";
    closeChatBtnEl.id = "mm-gc-close-btn";
    closeChatBtnEl.title = "Close chat (press T to reopen)";
    closeChatBtnEl.setAttribute("aria-label", "Close chat");
    closeChatBtnEl.textContent = "Ã—";
    closeChatBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      hideChatOverlay();
    });

    headerEl.appendChild(roomBadgeEl);
    headerEl.appendChild(roomInputEl);
    headerEl.appendChild(roomJoinBtnEl);
    headerEl.appendChild(disableChatBtnEl);
    headerEl.appendChild(closeChatBtnEl);

    stackEl = document.createElement("div");
    stackEl.id = "mm-gc-stack";

    composerEl = document.createElement("div");
    composerEl.id = "mm-gc-composer";

    composerEl.addEventListener("pointerdown", (e) => {
      if (
        e.target === fileInputEl ||
        e.target.closest("#mm-gc-pfp-btn") ||
        e.target === sendBtnEl
      ) {
        return;
      }
      e.stopPropagation();
      e.stopImmediatePropagation();
      requestAnimationFrame(() => {
        if (composerOpen) focusChatInput();
      });
    }, true);

    composerEl.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);

    const pfpBtn = document.createElement("button");
    pfpBtn.type = "button";
    pfpBtn.id = "mm-gc-pfp-btn";
    pfpBtn.title = "Upload PFP (auto-resized to 128x128 & saved)";

    pfpPreviewEl = document.createElement("img");
    pfpPreviewEl.id = "mm-gc-pfp-preview";
    pfpPreviewEl.width = 128;
    pfpPreviewEl.height = 128;
    pfpPreviewEl.alt = "PFP";
    pfpPreviewEl.src = userPfp;

    const pfpLabel = document.createElement("span");
    pfpLabel.textContent = "PFP";

    pfpBtn.appendChild(pfpPreviewEl);
    pfpBtn.appendChild(pfpLabel);

    fileInputEl = document.createElement("input");
    fileInputEl.type = "file";
    fileInputEl.accept = "image/*";
    fileInputEl.style.display = "none";

    pfpBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      fileInputEl?.click();
    });

    fileInputEl.addEventListener("change", async () => {
      const file = fileInputEl.files && fileInputEl.files[0];
      fileInputEl.value = "";
      if (!file) return;
      try {
        const resizedUrl = await resizeImageTo128(file);
        savePfp(resizedUrl);
      } catch {
        // Ignore invalid image selection
      }
      if (composerOpen) focusChatInput();
    });

    inputEl = document.createElement("input");
    inputEl.type = "text";
    inputEl.id = "mm-gc-input";
    inputEl.maxLength = 220;
    inputEl.autocomplete = "off";
    inputEl.spellcheck = false;
    inputEl.placeholder = "Type message (Enter to send, Esc to close)...";

    const isolateInputEvent = (e) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    inputEl.addEventListener("beforeinput", isolateInputEvent, true);
    inputEl.addEventListener("input", isolateInputEvent, true);
    inputEl.addEventListener("keypress", isolateInputEvent, true);
    inputEl.addEventListener("keyup", isolateInputEvent, true);
    inputEl.addEventListener("paste", isolateInputEvent, true);
    inputEl.addEventListener("keydown", processComposerKeyDown, true);

    sendBtnEl = document.createElement("button");
    sendBtnEl.type = "button";
    sendBtnEl.id = "mm-gc-send-btn";
    sendBtnEl.textContent = "Send";
    sendBtnEl.addEventListener("click", async (e) => {
      e.stopPropagation();
      await submitCurrentInput();
    });

    composerEl.appendChild(pfpBtn);
    composerEl.appendChild(fileInputEl);
    composerEl.appendChild(inputEl);
    composerEl.appendChild(sendBtnEl);

    rootEl.appendChild(disabledBannerEl);
    rootEl.appendChild(headerEl);
    rootEl.appendChild(stackEl);
    rootEl.appendChild(composerEl);

    document.body.appendChild(rootEl);
    syncVisibilityStateUI();
  }

  function onWindowKeyDown(e) {
    if (modalOpen && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeRulesModal();
      return;
    }

    if (isTypingTarget(e.target)) return;

    if ((e.key === "t" || e.key === "T") && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (!isChatOverlayVisible()) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        showChatOverlay();
        return;
      }

      if (enabled && !composerOpen && (!inLobby || manualRoomOverride)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        openComposer();
        return;
      }
    }

    if (!enabled || (inLobby && !manualRoomOverride)) return;

    if (composerOpen) {
      if (
        e.target === fileInputEl ||
        e.target === pfpPreviewEl ||
        isComposerControl(e.target) ||
        isHeaderControl(e.target)
      ) {
        return;
      }

      processComposerKeyDown(e);
    }
  }

  function onWindowKeyPassThrough(e) {
    if (!enabled || (inLobby && !manualRoomOverride) || !composerOpen) return;
    if (
      isComposerControl(e.target) ||
      isHeaderControl(e.target) ||
      document.activeElement === inputEl ||
      document.activeElement === roomInputEl
    ) {
      return;
    }
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function enableChat() {
    if (enabled) return;
    enabled = true;
    ensureProfanityLibrary();
    syncVisibilityStateUI();
    if (canConnectSocket()) {
      connectRoomSocket();
    }
  }

  function disableChat() {
    enabled = false;
    manualRoomOverride = false;
    closeComposer();
    disconnectRoomSocket(true);
    syncVisibilityStateUI();
  }

  function init() {
    if (initialized) return;
    initialized = true;
    ensureProfanityLibrary();
    buildUI();
    hookConsole();
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("keyup", onWindowKeyPassThrough, true);
    window.addEventListener("keypress", onWindowKeyPassThrough, true);

    if (hasCompletedFirstTime()) {
      enableChat();
    } else {
      disableChat();
    }
  }

  function start() {
    if (document.body) {
      init();
    } else {
      window.addEventListener("DOMContentLoaded", init, { once: true });
    }
  }

  window.__roomGlassChatInstance = {
    id: SCRIPT_ID,
    enable: enableChat,
    disable: disableChat,
    show: showChatOverlay,
    hide: hideChatOverlay,
    setRoom: (room) => setCurrentRoom(room, { manual: true }),
    joinRoom: (room) => setCurrentRoom(room, { manual: true }),
    setLevelId: setCurrentLevelId,
    openRules: openRulesModal,
  };

  start();
})();
