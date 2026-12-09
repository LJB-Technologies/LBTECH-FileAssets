(async function () {
    if (window.__SK_CHAT_LOADED__) return;
    window.__SK_CHAT_LOADED__ = true;

    // Load Trystero (Serverless WebRTC via public Nostr relays)
    const {
        joinRoom
    } = await import('https://esm.run/trystero/nostr');

    // --- STATE (Loaded from localStorage) ---
    const state = {
        skid: 'Unknown',
        nickname: 'Player',
        roomCode: null,
        handle: localStorage.getItem('sk_chat_handle') || '',
        pfp: localStorage.getItem('sk_chat_pfp') || '',
        gradTop: localStorage.getItem('sk_chat_grad_top') || '#fbfbfb',
        gradBottom: localStorage.getItem('sk_chat_grad_bottom') || '#fbfbfb',
        roomInstance: null,
        sendChat: null,
        isTyping: false
    };

    // --- CONSOLE INTERCEPTOR ---
    const origLog = console.log;
    console.log = function (...args) {
        origLog.apply(console, args);
        const msg = args.map(a => (typeof a === 'string' ? a: JSON.stringify(a))).join(' ');

        // 1. Detect Nickname
        const nickMatch = msg.match(/Nickname:\s*([^\s\r\n]+)/);
        if (nickMatch && nickMatch[1]) {
            state.nickname = nickMatch[1];
            if (!state.handle) {
                state.handle = state.nickname;
                localStorage.setItem('sk_chat_handle', state.handle);
            }
            updateStatusUI();
        }

        // 2. Detect SKID
        const skidMatch = msg.match(/userId:\s*([a-zA-Z0-9_-]+)/);
        if (skidMatch && skidMatch[1]) {
            state.skid = skidMatch[1];
            updateStatusUI();
        }

        // 3. Detect Room Code
        const roomMatch = msg.match(/OnJoinedRoom:\s*name=([a-zA-Z0-9_-]+)/);
        if (roomMatch && roomMatch[1]) {
            const newRoom = roomMatch[1];
            if (state.roomCode !== newRoom) {
                state.roomCode = newRoom;
                connectToLobby(newRoom);
                updateStatusUI();
            }
        }
    };

    // --- STYLES (Smash Karts Theme) ---
    const style = document.createElement('style');
    style.textContent = `
    #sk-chat-root * {
    box-sizing: border-box;
    font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
    user-select: none;
    }
    /* Draggable Settings Window */
    #sk-panel {
    position: fixed;
    top: 15px;
    right: 15px;
    width: 260px;
    background: #0a69c9;
    border: 3px solid #5992e5;
    box-shadow: 0 6px 0 #004f91, 0 10px 20px rgba(0,0,0,0.5);
    border-radius: 12px;
    color: white;
    z-index: 2147483647;
    overflow: hidden;
    }
    #sk-panel-header {
    background: #004f91;
    padding: 8px 12px;
    font-weight: 800;
    font-size: 13px;
    cursor: move;
    display: flex;
    justify-content: space-between;
    align-items: center;
    letter-spacing: 0.5px;
    }
    #sk-panel-toggle {
    background: #5992e5;
    border: none;
    color: white;
    border-radius: 4px;
    cursor: pointer;
    font-weight: bold;
    padding: 2px 6px;
    }
    #sk-panel-body {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
    font-size: 12px;
    }
    #sk-panel-body.minimized {
    display: none;
    }
    .sk-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    }
    .sk-label {
    color: #a8ceff;
    font-weight: 700;
    font-size: 10px;
    text-transform: uppercase;
    }
    .sk-input {
    background: #004f91;
    border: 2px solid #5992e5;
    border-radius: 6px;
    color: white;
    padding: 5px 8px;
    font-size: 12px;
    outline: none;
    }
    .sk-badge {
    background: #004f91;
    padding: 4px 8px;
    border-radius: 6px;
    font-family: monospace;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    }
    .sk-pfp-row {
    display: flex;
    align-items: center;
    gap: 8px;
    }
    #sk-pfp-preview {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: #004f91;
    border: 2px solid #5992e5;
    object-fit: cover;
    flex-shrink: 0;
    }
    .sk-grad-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    background: #004f91;
    padding: 5px 8px;
    border-radius: 6px;
    border: 2px solid #5992e5;
    }
    .sk-color-wrap {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
    }
    .sk-color-picker {
    width: 22px;
    height: 22px;
    border: none;
    background: none;
    cursor: pointer;
    padding: 0;
    }
    #sk-grad-preview {
    font-weight: 900;
    font-size: 12px;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    filter: drop-shadow(0 1px 0 #004f91);
    }
    .sk-btn {
    background: #5992e5;
    border: none;
    border-bottom: 3px solid #004f91;
    color: white;
    font-weight: 700;
    padding: 5px 10px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 11px;
    }
    .sk-btn:active {
    transform: translateY(2px);
    border-bottom-width: 1px;
    }

    /* Top-Left Message Stack */
    #sk-feed {
    position: fixed;
    top: 15px;
    left: 15px;
    width: 320px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    z-index: 2147483646;
    pointer-events: none;
    }
    .sk-msg {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    background: #5b8fdc;
    border: 2px solid #5992e5;
    box-shadow: 0 4px 0 #004f91;
    border-radius: 12px;
    padding: 8px 10px;
    color: white;
    animation: skPopIn 0.25s cubic-bezier(0.175, 0.885, 0.32, 1.275) forwards;
    }
    .sk-msg.removing {
    animation: skPopOut 0.2s ease forwards;
    }
    .sk-msg-avatar {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    border: 2px solid #004f91;
    background: #0a69c9;
    flex-shrink: 0;
    object-fit: cover;
    }
    .sk-msg-content {
    display: flex;
    flex-direction: column;
    word-break: break-word;
    }
    .sk-msg-author {
    font-size: 12px;
    font-weight: 900;
    display: inline-block;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    filter: drop-shadow(0 1px 0 #004f91);
    }
    .sk-msg-text {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    color: #ffffff;
    }

    /* Bottom-Left Chat Input Box */
    #sk-input-wrap {
    position: fixed;
    bottom: 20px;
    left: 20px;
    width: 320px;
    background: #0a69c9;
    border: 3px solid #5992e5;
    box-shadow: 0 5px 0 #004f91;
    border-radius: 10px;
    padding: 6px;
    display: none;
    z-index: 2147483647;
    }
    #sk-input-wrap.active {
    display: flex;
    animation: skPopIn 0.15s ease-out;
    }
    #sk-chat-input {
    width: 100%;
    background: #004f91;
    border: none;
    border-radius: 6px;
    color: white;
    padding: 8px 10px;
    font-size: 13px;
    font-weight: 600;
    outline: none;
    }

    @keyframes skPopIn {
    0% { opacity: 0; transform: scale(0.8) translateY(-10px); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
    }
    @keyframes skPopOut {
    0% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(0.8) translateY(-10px); }
    }
    `;
    document.head.appendChild(style);

    // --- UI CONSTRUCTION ---
    const root = document.createElement('div');
    root.id = 'sk-chat-root';
    root.innerHTML = `
    <div id="sk-feed"></div>

    <div id="sk-input-wrap">
    <input id="sk-chat-input" type="text" maxlength="140" placeholder="Press Enter to send, Esc to cancel..." />
    </div>

    <div id="sk-panel">
    <div id="sk-panel-header">
    <span>SMASH CHAT (P2P)</span>
    <button id="sk-panel-toggle">–</button>
    </div>
    <div id="sk-panel-body">
    <div class="sk-row">
    <span class="sk-label">Profile & Handle</span>
    <div class="sk-pfp-row">
    <img id="sk-pfp-preview" src="${state.pfp || defaultAvatar()}" />
    <input id="sk-handle-input" class="sk-input" style="width: 100%;" placeholder="Unique Handle" value="${escapeHTML(state.handle)}" />
    </div>
    <label class="sk-btn" style="text-align:center; margin-top:2px;">
    Upload Avatar (128x128)
    <input id="sk-pfp-file" type="file" accept="image/*" style="display:none;" />
    </label>
    </div>

    <div class="sk-row">
    <span class="sk-label">Name Gradient (Top → Bottom)</span>
    <div class="sk-grad-row">
    <label class="sk-color-wrap">
    Top <input id="sk-grad-top" class="sk-color-picker" type="color" value="${state.gradTop}" />
    </label>
    <label class="sk-color-wrap">
    Btm <input id="sk-grad-btm" class="sk-color-picker" type="color" value="${state.gradBottom}" />
    </label>
    <span id="sk-grad-preview">Preview</span>
    </div>
    </div>

    <div class="sk-row">
    <span class="sk-label">Detected Room</span>
    <div id="sk-room-status" class="sk-badge">Waiting for lobby...</div>
    </div>

    <div class="sk-row">
    <span class="sk-label">Detected User / SKID</span>
    <div id="sk-user-status" class="sk-badge">Waiting for logs...</div>
    </div>
    <div style="font-size:10px; color:#a8ceff; text-align:center;">
    Press <b>T</b> in-game to chat
    </div>
    </div>
    </div>
    `;
    document.body.appendChild(root);

    function defaultAvatar() {
        return 'data:image/svg+xml;utf8,<svg xmlns="http://w3.org" viewBox="0 0 36 36"><rect fill="%23004f91" width="36" height="36"/><circle cx="18" cy="14" r="6" fill="%235992e5"/><path d="M8 32c0-6 4-10 10-10s10 4 10 10" fill="%235992e5"/></svg>';
    }

    // --- UI EVENTS & PERSISTENCE ---
    const panel = document.getElementById('sk-panel');
    const header = document.getElementById('sk-panel-header');
    const body = document.getElementById('sk-panel-body');
    const toggleBtn = document.getElementById('sk-panel-toggle');
    const handleInput = document.getElementById('sk-handle-input');
    const pfpFile = document.getElementById('sk-pfp-file');
    const pfpPreview = document.getElementById('sk-pfp-preview');
    const gradTopInput = document.getElementById('sk-grad-top');
    const gradBtmInput = document.getElementById('sk-grad-btm');
    const gradPreview = document.getElementById('sk-grad-preview');
    const inputWrap = document.getElementById('sk-input-wrap');
    const chatInput = document.getElementById('sk-chat-input');
    const feed = document.getElementById('sk-feed');
    function updateGradientPreview() {
        gradPreview.style.backgroundImage = linear-gradient(180deg, $ {
            state.gradTop
        } 0%, $ {
            state.gradBottom
        } 100%);
    }
    updateGradientPreview();
    toggleBtn.onclick = () => {
        body.classList.toggle('minimized');
        toggleBtn.textContent = body.classList.contains('minimized') ? '+': '–';
    };
    handleInput.oninput = (e) => {
        state.handle = e.target.value.trim() || state.nickname;
        localStorage.setItem('sk_chat_handle', state.handle);
    };
    gradTopInput.oninput = (e) => {
        state.gradTop = e.target.value;
        localStorage.setItem('sk_chat_grad_top', state.gradTop);
        updateGradientPreview();
    };
    gradBtmInput.oninput = (e) => {
        state.gradBottom = e.target.value;
        localStorage.setItem('sk_chat_grad_bottom', state.gradBottom);
        updateGradientPreview();
    };
    // Resize & center-crop uploaded avatar strictly to 128x128 JPEG
    pfpFile.onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            const img = new Image();
            img.onload = () => {
                const size = 128;
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext('2d');
                // Center-crop to square before scaling to 128x128
                const minSide = Math.min(img.width, img.height);
                const sx = (img.width - minSide) / 2;
                const sy = (img.height - minSide) / 2;
                ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
                const compressed = canvas.toDataURL('image/jpeg', 0.75);
                state.pfp = compressed;
                pfpPreview.src = compressed;
                localStorage.setItem('sk_chat_pfp', compressed);
            };
            img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
    };
    // Draggable Panel Logic
    let isDragging = false,
    offsetX = 0,
    offsetY = 0;
    header.onmousedown = (e) => {
        isDragging = true;
        offsetX = e.clientX - panel.offsetLeft;
        offsetY = e.clientY - panel.offsetTop;
    };
    window.onmousemove = (e) => {
        if (!isDragging) return;
        panel.style.left = (e.clientX - offsetX) + 'px';
        panel.style.top = (e.clientY - offsetY) + 'px';
        panel.style.right = 'auto';
    };
    window.onmouseup = () => {
        isDragging = false;
    };
    function updateStatusUI() {
        document.getElementById('sk-room-status').textContent = state.roomCode || 'Not in room';
        document.getElementById('sk-user-status').textContent = $ {
            state.nickname
        } ($ {
                state.skid.slice(0, 6)}...);
        if (!handleInput.value && state.handle) handleInput.value = state.handle;
    }
    // --- WEBRTC ROOM CONNECTION ---
    function connectToLobby(roomCode) {
        if (state.roomInstance) {
            state.roomInstance.leave();
        }
        const config = {
            appId: 'smash-karts-p2p-chat-v1'
        };
        const room = joinRoom(config, sk-lobby-$ {
            roomCode
        });
        const [sendChat,
            getChat] = room.makeAction('chat');
        state.roomInstance = room;
        state.sendChat = sendChat;
        getChat((data) => {
            renderMessage(data);
        });
        renderMessage( {
            handle: 'System',
            text: Connected to lobby $ {
                roomCode
            },
            pfp: defaultAvatar(),
            gradTop: '#fbfbfb',
            gradBottom: '#a8ceff'
        });
    }
    // --- MESSAGE RENDERING (Max 5 Stacked) ---
    function renderMessage( {
        handle, text, pfp, gradTop, gradBottom
    }) {
        const topColor = /^#[0-9A-Fa-f]{6}$/.test(gradTop) ? gradTop: '#fbfbfb';
        const btmColor = /^#[0-9A-Fa-f]{6}$/.test(gradBottom) ? gradBottom: '#fbfbfb';
        const el = document.createElement('div');
        el.className = 'sk-msg';
        el.innerHTML = < img class = "sk-msg-avatar" src = "${pfp || defaultAvatar()}" /> <div class="sk-msg-content">
            <span class="sk-msg-author" style="background-image: linear-gradient(180deg, ${topColor} 0%, ${btmColor} 100%);">${escapeHTML(handle || 'Player')}</span> <span class="sk-msg-text">${escapeHTML(text)}</span>
        </div>;
        feed.appendChild(el);
        while (feed.children.length > 5) {
            const oldest = feed.firstElementChild;
            if (oldest && !oldest.classList.contains('removing')) {
                oldest.classList.add('removing');
                setTimeout(() => oldest.remove(), 200);
            } else {
                oldest.remove();
            }
        }
    }
    function escapeHTML(str) {
        return String(str).replace(/[&<>
            '"]/g, tag => ({
            '&': '&', '<': '<', '>': '>', "'": ''', '"': '"'
            }[tag]));
            }
            // --- KEYBOARD CONTROLS ('T' TO CHAT) ---
            window.addEventListener('keydown', (e) => {
            if (document.activeElement === handleInput) return;
            if ((e.key === 't' || e.key === 'T') && !state.isTyping) {
                e.preventDefault();
                e.stopPropagation();
                state.isTyping = true;
                inputWrap.classList.add('active');
                chatInput.focus();
            } else if (e.key === 'Escape' && state.isTyping) {
                closeChatInput();
            }
            }, true);
            chatInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                const text = chatInput.value.trim();
                if (text) {
                    const payload = {
                        handle: state.handle || state.nickname,
                        text,
                        pfp: state.pfp || defaultAvatar(),
                        gradTop: state.gradTop,
                        gradBottom: state.gradBottom
                    };
                    renderMessage(payload);
                    if (state.sendChat) {
                        state.sendChat(payload);
                    }
                }
                closeChatInput();
            } else if (e.key === 'Escape') {
                closeChatInput();
            }
            });
            function closeChatInput() {
            state.isTyping = false;
            chatInput.value = '';
            chatInput.blur();
            inputWrap.classList.remove('active');
            }
            })();