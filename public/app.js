(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const state = {
    email: null,
    token: null,
    mode: 'login',
    socket: null,
    viewMode: 'room',
    currentRoomId: null,
    currentRoomName: null,
    currentDmPeer: null,
    currentDmPairKey: null,
    rooms: [],
    dmConversations: [],
    onlineUsers: [],
    renderedMessageIds: new Set(),
    typingUsers: new Map(),
    dmTypingUsers: new Map(),
    unreadDms: new Map(),
    unreadRooms: new Map(),
    typingSentAt: 0,
    hadJoined: false,
    awaitingOpenDm: false,
    sidebarOpen: false,
  };

  const TYPING_THROTTLE_MS = 2000;
  const TYPING_CLEAR_MS = 3000;
  const TOKEN_KEY = 'chat.token';

  // ---------- helpers ----------

  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function formatTime(iso) {
    const date = iso instanceof Date ? iso : new Date(iso);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function showToast(message) {
    const toast = $('toast');
    const body = $('toastBody');
    body.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0 text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg><span></span>';
    body.querySelector('span').textContent = message;
    toast.classList.remove('hidden');
    toast.classList.add('flex');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      toast.classList.add('hidden');
      toast.classList.remove('flex');
    }, 3500);
  }

  function setConnectionStatus(connected) {
    const dot = $('connectionStatus');
    dot.classList.toggle('bg-emerald-500', connected);
    dot.classList.toggle('bg-red-500', !connected);
    dot.title = connected ? 'Connected' : 'Disconnected';
  }

  // ---------- responsive sidebar ----------

  function openSidebar() {
    state.sidebarOpen = true;
    $('sidebar').classList.remove('-translate-x-full');
    $('sidebarBackdrop').classList.remove('hidden');
  }

  function closeSidebar() {
    state.sidebarOpen = false;
    $('sidebar').classList.add('-translate-x-full');
    $('sidebarBackdrop').classList.add('hidden');
  }

  function toggleSidebar() {
    if (state.sidebarOpen) {
      closeSidebar();
    } else {
      openSidebar();
    }
  }

  // ---------- DM notifications ----------

  function avatarInitials(email) {
    const local = String(email).split('@')[0] || '?';
    return local.slice(0, 2).toUpperCase();
  }

  function dismissNotification(card) {
    if (!card || !card.isConnected) return;
    card.classList.add('leaving');
    clearTimeout(card._dismissTimer);
    setTimeout(() => card.remove(), 220);
  }

  function showDmNotification(peer, message) {
    const container = $('notifications');
    while (container.children.length >= 3) {
      container.firstElementChild.remove();
    }
    const isSelf = message.senderEmail === state.email;
    const title = isSelf ? 'Message delivered' : 'New direct message';
    const subtitle = isSelf ? `to ${peer}` : peer;
    const preview = isSelf ? `You: ${message.content}` : message.content;
    const avatar = avatarInitials(
      isSelf ? message.recipientEmail : message.senderEmail,
    );

    const card = document.createElement('div');
    card.className =
      'notification pointer-events-auto w-full max-w-sm overflow-hidden rounded-xl border border-slate-700/60 bg-slate-900/95 shadow-2xl backdrop-blur';
    card.innerHTML = `
      <div class="flex items-start gap-3 p-3">
        <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-brand-500 to-brand-700 text-xs font-bold text-white">${escapeHtml(avatar)}</div>
        <div class="min-w-0 flex-1">
          <div class="flex items-baseline justify-between gap-2">
            <p class="text-[11px] font-semibold uppercase tracking-wider text-brand-300">${escapeHtml(title)}</p>
            <span class="shrink-0 text-[10px] text-slate-500">${escapeHtml(formatTime(message.createdAt))}</span>
          </div>
          <p class="truncate text-sm font-semibold text-slate-100">${escapeHtml(subtitle)}</p>
          <p class="mt-0.5 truncate text-xs text-slate-400">${escapeHtml(preview)}</p>
        </div>
        <button class="shrink-0 rounded-md p-1 text-slate-500 transition hover:bg-slate-800 hover:text-slate-300" type="button" title="Dismiss">✕</button>
      </div>
        <button title="Open conversation" class="block w-full border-t border-slate-800 bg-slate-900/60 px-3 py-1.5 text-left text-xs font-semibold text-brand-400 transition hover:bg-slate-800 hover:text-brand-300" type="button">Open conversation</button>`;

    card
      .querySelector('button[title="Dismiss"]')
      .addEventListener('click', (event) => {
        event.stopPropagation();
        dismissNotification(card);
      });
    card
      .querySelector('button[title="Open conversation"]')
      .addEventListener('click', () => {
        dismissNotification(card);
        openDm(peer);
      });

    container.appendChild(card);
    card._dismissTimer = setTimeout(() => dismissNotification(card), 6000);
  }

  // ---------- DOM rendering ----------

  function renderRooms() {
    const list = $('roomsList');
    list.innerHTML = '';
    for (const room of state.rooms) {
      const active = room.id === state.currentRoomId;
      const li = document.createElement('li');
      li.className =
        'group flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm transition ' +
        (active
          ? 'bg-brand-600 text-white'
          : 'text-slate-300 hover:bg-slate-800');
      const unread = state.unreadRooms.get(room.id) || 0;
      li.innerHTML = `
        <span class="text-slate-500 ${active ? 'text-brand-200' : ''}">#</span>
        <span class="truncate font-medium">${escapeHtml(room.name)}</span>
        ${
          !active && unread > 0
            ? `<span class="ml-auto rounded-full bg-brand-500 px-1.5 py-0.5 text-[10px] font-bold text-white">${unread}</span>`
            : ''
        }`;
      li.addEventListener('click', () => joinRoom(room.id, room.name));
      list.appendChild(li);
    }
  }

  function renderOnlineUsers(users) {
    const list = $('usersList');
    list.innerHTML = '';
    const others = (users || []).filter((email) => email !== state.email);
    if (others.length === 0) {
      const li = document.createElement('li');
      li.className = 'px-3 py-1 text-xs text-slate-500';
      li.textContent = 'No one else online';
      list.appendChild(li);
      return;
    }
    for (const email of others) {
      const li = document.createElement('li');
      li.className =
        'flex cursor-pointer items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-slate-300 transition hover:bg-slate-800';
      li.innerHTML = `
        <span class="relative flex h-2 w-2">
          <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
          <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
        </span>
        <span class="truncate">${escapeHtml(email)}</span>`;
      li.title = `Start a DM with ${email}`;
      li.addEventListener('click', () => openDm(email));
      list.appendChild(li);
    }
  }

  function renderDms() {
    const list = $('dmList');
    list.innerHTML = '';
    if (!state.dmConversations || state.dmConversations.length === 0) {
      const li = document.createElement('li');
      li.className = 'px-3 py-1 text-xs text-slate-500';
      li.textContent = 'No conversations yet';
      list.appendChild(li);
      return;
    }
    for (const conv of state.dmConversations) {
      const active =
        state.viewMode === 'dm' && conv.peerEmail === state.currentDmPeer;
      const online = state.onlineUsers.includes(conv.peerEmail);
      const unread = state.unreadDms.get(conv.peerEmail) || 0;
      const preview = conv.lastMessage
        ? `${conv.lastMessage.senderEmail === state.email ? 'You: ' : ''}${conv.lastMessage.content}`
        : '';
      const li = document.createElement('li');
      li.className =
        'group flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm transition ' +
        (active
          ? 'bg-brand-600 text-white'
          : 'text-slate-300 hover:bg-slate-800');
      li.innerHTML = `
        <span class="relative flex h-2 w-2 shrink-0">
          <span class="relative inline-flex h-2 w-2 rounded-full ${
            online ? 'bg-emerald-500' : 'bg-slate-600'
          }"></span>
        </span>
        <span class="min-w-0">
          <span class="block truncate font-medium">${escapeHtml(conv.peerEmail)}</span>
          <span class="block truncate text-xs ${
            active ? 'text-brand-100/80' : 'text-slate-500'
          }">${escapeHtml(preview)}</span>
        </span>
        ${
          unread > 0
            ? `<span class="ml-auto rounded-full bg-brand-500 px-1.5 py-0.5 text-[10px] font-bold text-white">${unread}</span>`
            : ''
        }`;
      li.addEventListener('click', () => openDm(conv.peerEmail));
      list.appendChild(li);
    }
  }

  function renderHistory(history) {
    const container = $('messages');
    container.innerHTML = '';
    state.renderedMessageIds.clear();
    for (const message of history) {
      appendMessage(message);
    }
    container.scrollTop = container.scrollHeight;
  }

  function appendMessage(message) {
    if (
      state.viewMode !== 'room' ||
      message.roomId !== state.currentRoomId ||
      state.renderedMessageIds.has(message.id)
    ) {
      return;
    }
    state.renderedMessageIds.add(message.id);
    appendMessageBubble(message.email, message.content, message.createdAt);
  }

  function renderDmHistory(messages) {
    const container = $('messages');
    container.innerHTML = '';
    state.renderedMessageIds.clear();
    for (const message of messages) {
      appendDmMessage(message);
    }
    container.scrollTop = container.scrollHeight;
  }

  function appendDmMessage(message) {
    if (state.viewMode !== 'dm' || state.renderedMessageIds.has(message.id)) {
      return;
    }
    state.renderedMessageIds.add(message.id);
    appendMessageBubble(
      message.senderEmail,
      message.content,
      message.createdAt,
    );
  }

  function appendMessageBubble(email, content, createdAt) {
    const self = email === state.email;
    const container = $('messages');
    const wrapper = document.createElement('div');
    wrapper.className = `flex ${self ? 'justify-end' : 'justify-start'}`;

    const bubble = document.createElement('div');
    bubble.className = `max-w-[85%] rounded-2xl px-4 py-2 text-sm shadow sm:max-w-[75%] ${
      self
        ? 'rounded-br-md bg-brand-600 text-white'
        : 'rounded-bl-md bg-slate-800 text-slate-100'
    }`;

    const header = document.createElement('div');
    header.className = `mb-0.5 flex items-baseline gap-2 text-xs ${
      self ? 'text-brand-100/80 justify-end' : 'text-slate-400'
    }`;
    header.innerHTML = `
      <span class="font-semibold">${escapeHtml(email)}</span>
      <span>${escapeHtml(formatTime(createdAt))}</span>`;

    const body = document.createElement('p');
    body.className = 'whitespace-pre-wrap break-words';
    body.textContent = content;

    bubble.appendChild(header);
    bubble.appendChild(body);
    wrapper.appendChild(bubble);
    container.appendChild(wrapper);

    const nearBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight <
      120;
    if (nearBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function appendSystem(content) {
    const container = $('messages');
    const div = document.createElement('div');
    div.className = 'flex justify-center';
    div.innerHTML = `
      <span class="rounded-full bg-slate-800/60 px-3 py-1 text-xs italic text-slate-400">
        ${escapeHtml(content)}
      </span>`;
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
  }

  function renderTypingIndicator() {
    const source =
      state.viewMode === 'dm' ? state.dmTypingUsers : state.typingUsers;
    const names = [...source.keys()].filter((name) => name !== state.email);
    const el = $('typingIndicator');
    if (names.length === 0) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    el.textContent =
      names.length === 1
        ? `${names[0]} is typing…`
        : `${names.join(', ')} are typing…`;
  }

  // ---------- socket ----------

  function connect() {
    state.socket = io({ auth: { token: state.token } });

    state.socket.on('connect', () => {
      setConnectionStatus(true);
      if (state.hadJoined) {
        if (state.viewMode === 'dm' && state.currentDmPeer) {
          openDm(state.currentDmPeer);
        } else if (state.currentRoomId) {
          joinRoom(state.currentRoomId, state.currentRoomName);
        }
      }
    });

    state.socket.on('disconnect', () => setConnectionStatus(false));

    state.socket.on('ready', ({ email }) => {
      state.email = email;
      $('sidebarNickname').textContent = `Connected as ${email}`;
      loadRooms();
      loadDms();
    });

    state.socket.on('room:new', (room) => {
      const exists = state.rooms.some((r) => r.id === room.id);
      if (!exists) {
        state.rooms.push(room);
        renderRooms();
      }
    });

    state.socket.on('users:online', ({ users }) => {
      state.onlineUsers = users || [];
      renderOnlineUsers(state.onlineUsers);
      renderDms();
    });

    state.socket.on('history', ({ roomId, messages }) => {
      if (state.viewMode !== 'room' || roomId !== state.currentRoomId) return;
      renderHistory(messages);
      enableChat();
    });

    state.socket.on('message:new', (message) => {
      if (state.viewMode === 'room' && message.roomId === state.currentRoomId) {
        appendMessage(message);
        return;
      }
      state.unreadRooms.set(
        message.roomId,
        (state.unreadRooms.get(message.roomId) || 0) + 1,
      );
      renderRooms();
    });

    state.socket.on('system', ({ roomId, content }) => {
      if (state.viewMode !== 'room' || roomId !== state.currentRoomId) return;
      appendSystem(content);
    });

    state.socket.on('typing', ({ email, isTyping }) => {
      if (state.viewMode !== 'room') return;
      if (isTyping) {
        const existing = state.typingUsers.get(email);
        if (existing) clearTimeout(existing);
        state.typingUsers.set(
          email,
          setTimeout(() => {
            state.typingUsers.delete(email);
            renderTypingIndicator();
          }, TYPING_CLEAR_MS),
        );
      } else {
        const existing = state.typingUsers.get(email);
        if (existing) clearTimeout(existing);
        state.typingUsers.delete(email);
      }
      renderTypingIndicator();
    });

    state.socket.on('dm:history', ({ pairKey, peerEmail, messages }) => {
      if (state.viewMode !== 'dm' || peerEmail !== state.currentDmPeer) return;
      state.awaitingOpenDm = false;
      state.currentDmPairKey = pairKey;
      renderDmHistory(messages);
      enableChat();
    });

    state.socket.on('dm:new', ({ pairKey, message }) => {
      if (state.viewMode === 'dm' && pairKey === state.currentDmPairKey) {
        appendDmMessage(message);
        return;
      }
      const peer =
        message.senderEmail === state.email
          ? message.recipientEmail
          : message.senderEmail;
      state.unreadDms.set(peer, (state.unreadDms.get(peer) || 0) + 1);
      upsertDmConversation(peer, message);
      showDmNotification(peer, message);
    });

    state.socket.on('dm:typing', ({ pairKey, email, isTyping }) => {
      if (state.viewMode !== 'dm' || pairKey !== state.currentDmPairKey) return;
      if (isTyping) {
        const existing = state.dmTypingUsers.get(email);
        if (existing) clearTimeout(existing);
        state.dmTypingUsers.set(
          email,
          setTimeout(() => {
            state.dmTypingUsers.delete(email);
            renderTypingIndicator();
          }, TYPING_CLEAR_MS),
        );
      } else {
        const existing = state.dmTypingUsers.get(email);
        if (existing) clearTimeout(existing);
        state.dmTypingUsers.delete(email);
      }
      renderTypingIndicator();
    });

    state.socket.on('error', ({ message }) => {
      if (message && message.includes('token')) {
        handleAuthFailure(message);
        return;
      }
      if (state.awaitingOpenDm) {
        state.awaitingOpenDm = false;
        leaveRoom();
      }
      showToast(message);
    });
  }

  function handleAuthFailure(message) {
    showToast(message);
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    state.token = null;
    state.email = null;
    state.hadJoined = false;
    state.awaitingOpenDm = false;
    state.currentRoomId = null;
    state.currentDmPeer = null;
    state.currentDmPairKey = null;
    state.dmConversations = [];
    state.onlineUsers = [];
    state.unreadDms.clear();
    state.unreadRooms.clear();
    state.dmTypingUsers.clear();
    localStorage.removeItem(TOKEN_KEY);
    $('app').classList.add('hidden');
    $('loginOverlay').classList.remove('hidden');
    $('loginError').textContent = '';
    $('loginError').classList.add('hidden');
    $('passwordInput').value = '';
    $('emailInput').focus();
  }

  // ---------- actions ----------

  async function loadRooms() {
    try {
      const response = await fetch('/api/rooms');
      if (!response.ok) throw new Error('Failed to load rooms');
      state.rooms = await response.json();
      renderRooms();
      if (
        state.rooms.length > 0 &&
        !state.currentRoomId &&
        !state.currentDmPeer
      ) {
        const first = state.rooms[0];
        joinRoom(first.id, first.name);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function loadDms() {
    try {
      const { ok, data } = await api('/dms', { token: state.token });
      if (!ok) throw new Error('Failed to load direct messages');
      state.dmConversations = data || [];
      renderDms();
    } catch (err) {
      showToast(err.message);
    }
  }

  function joinRoom(roomId, roomName) {
    closeSidebar();
    state.viewMode = 'room';
    state.currentRoomId = roomId;
    state.currentRoomName = roomName;
    state.hadJoined = true;
    state.unreadRooms.delete(roomId);

    $('roomTitle').textContent = roomName;
    $('roomMeta').textContent = 'Loading messages…';
    disableChat();
    $('messages').innerHTML = '';
    state.renderedMessageIds.clear();
    state.typingUsers.clear();
    state.dmTypingUsers.clear();
    renderTypingIndicator();
    renderRooms();
    renderDms();
    renderOnlineUsers(state.onlineUsers);

    state.socket.emit('joinRoom', { roomId });
  }

  function openDm(peerEmail) {
    closeSidebar();
    state.viewMode = 'dm';
    state.currentDmPeer = peerEmail;
    state.hadJoined = true;
    state.awaitingOpenDm = true;
    state.unreadDms.delete(peerEmail);

    $('roomTitle').textContent = peerEmail;
    $('roomMeta').textContent = 'Loading messages…';
    disableChat();
    $('messages').innerHTML = '';
    state.renderedMessageIds.clear();
    state.typingUsers.clear();
    state.dmTypingUsers.clear();
    renderTypingIndicator();
    renderRooms();
    renderDms();
    renderOnlineUsers(state.onlineUsers);

    state.socket.emit('openDm', { peerEmail });
  }

  function upsertDmConversation(peerEmail, message) {
    const existing = state.dmConversations.find(
      (conv) => conv.peerEmail === peerEmail,
    );
    const lastMessage = {
      id: message.id,
      senderEmail: message.senderEmail,
      content: message.content,
      createdAt: message.createdAt,
    };
    if (existing) {
      existing.lastMessage = lastMessage;
    } else {
      state.dmConversations.push({ peerEmail, lastMessage });
    }
    state.dmConversations.sort(
      (a, b) =>
        new Date(b.lastMessage.createdAt) - new Date(a.lastMessage.createdAt),
    );
    renderDms();
  }

  async function createRoom(name) {
    try {
      const response = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || 'Failed to create room');
      }
      const exists = state.rooms.some((room) => room.id === data.id);
      if (!exists) {
        state.rooms.push(data);
      }
      renderRooms();
      joinRoom(data.id, data.name);
    } catch (err) {
      showToast(err.message);
    }
  }

  function sendMessage() {
    const input = $('messageInput');
    const content = input.value.trim();
    if (!content || !state.socket || !state.hadJoined) return;
    if (state.viewMode === 'dm') {
      if (!state.currentDmPeer) return;
      state.socket.emit('sendDm', {
        peerEmail: state.currentDmPeer,
        content,
      });
      input.value = '';
      emitTyping(false);
      return;
    }
    if (!state.currentRoomId) return;
    state.socket.emit('sendMessage', {
      roomId: state.currentRoomId,
      content,
    });
    input.value = '';
    emitTyping(false);
  }

  function leaveRoom() {
    const wasDm = state.viewMode === 'dm';
    if (wasDm) {
      state.currentDmPeer = null;
      state.currentDmPairKey = null;
    } else {
      state.currentRoomId = null;
      state.currentRoomName = null;
    }
    state.hadJoined = false;
    state.awaitingOpenDm = false;
    state.typingUsers.clear();
    state.dmTypingUsers.clear();
    renderTypingIndicator();
    disableChat();
    $('messages').innerHTML = '';
    state.renderedMessageIds.clear();
    $('roomTitle').textContent = '—';
    $('roomMeta').textContent = 'Select a conversation';
    renderRooms();
    renderDms();
    if (state.socket && !wasDm) {
      state.socket.emit('leaveRoom');
    }
  }

  function emitTyping(isTyping) {
    if (!state.socket || !state.hadJoined) return;
    const now = Date.now();
    if (isTyping && now - state.typingSentAt < TYPING_THROTTLE_MS) return;
    if (state.viewMode === 'dm') {
      if (!state.currentDmPeer) return;
      state.typingSentAt = now;
      state.socket.emit('dm:typing', {
        peerEmail: state.currentDmPeer,
        isTyping,
      });
      return;
    }
    if (!state.currentRoomId) return;
    state.typingSentAt = now;
    state.socket.emit('typing', {
      roomId: state.currentRoomId,
      isTyping,
    });
  }

  // ---------- chat UI state ----------

  function disableChat() {
    $('messageInput').disabled = true;
    $('sendButton').disabled = true;
  }

  function enableChat() {
    $('messageInput').disabled = false;
    $('sendButton').disabled = false;
    $('roomMeta').textContent = 'Press Enter to send';
    $('messageInput').focus();
  }

  // ---------- auth ----------

  async function api(path, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`/api${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    return { ok: response.ok, status: response.status, data };
  }

  function setMode(mode) {
    state.mode = mode;
    $('loginSubmit').textContent =
      mode === 'register' ? 'Create account' : 'Log in';
    $('loginModeToggle').textContent =
      mode === 'register'
        ? 'Already have an account? Log in'
        : 'No account? Create one';
    $('passwordInput').autocomplete =
      mode === 'register' ? 'new-password' : 'current-password';
  }

  async function submitAuth() {
    const email = $('emailInput').value.trim().toLowerCase().slice(0, 254);
    const password = $('passwordInput').value;
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const errorEl = $('loginError');

    errorEl.classList.add('hidden');
    if (!validEmail) {
      errorEl.textContent = 'Please enter a valid email address';
      errorEl.classList.remove('hidden');
      return;
    }
    if (password.length < 8) {
      errorEl.textContent = 'Password must be at least 8 characters';
      errorEl.classList.remove('hidden');
      return;
    }

    const submit = $('loginSubmit');
    const original = submit.textContent;
    submit.disabled = true;
    submit.textContent =
      state.mode === 'register' ? 'Creating…' : 'Logging in…';
    try {
      const endpoint =
        state.mode === 'register' ? '/auth/register' : '/auth/login';
      const { ok, status, data } = await api(endpoint, {
        method: 'POST',
        body: { email, password },
      });
      if (!ok) {
        const message = data?.message
          ? Array.isArray(data.message)
            ? data.message.join(', ')
            : data.message
          : 'Authentication failed';
        if (status === 409) setMode('login');
        errorEl.textContent = message;
        errorEl.classList.remove('hidden');
        return;
      }
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, state.token);
      $('loginError').classList.add('hidden');
      $('loginOverlay').classList.add('hidden');
      $('app').classList.remove('hidden');
      connect();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    } finally {
      submit.disabled = false;
      submit.textContent = original;
    }
  }

  async function logout() {
    if (state.token) {
      try {
        await api('/auth/logout', { method: 'POST', token: state.token });
      } catch {
        // ignore network errors on logout
      }
    }
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    state.token = null;
    state.email = null;
    state.hadJoined = false;
    state.awaitingOpenDm = false;
    state.currentRoomId = null;
    state.currentDmPeer = null;
    state.currentDmPairKey = null;
    state.dmConversations = [];
    state.onlineUsers = [];
    state.unreadDms.clear();
    state.unreadRooms.clear();
    state.dmTypingUsers.clear();
    localStorage.removeItem(TOKEN_KEY);
    $('messages').innerHTML = '';
    $('roomTitle').textContent = '—';
    $('roomMeta').textContent = 'Select a conversation';
    renderDms();
    renderOnlineUsers([]);
    $('app').classList.add('hidden');
    $('loginOverlay').classList.remove('hidden');
    setMode('login');
    $('emailInput').value = '';
    $('passwordInput').value = '';
    $('emailInput').focus();
  }

  // ---------- wire up DOM ----------

  $('loginForm').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitAuth();
  });

  $('loginModeToggle').addEventListener('click', () => {
    setMode(state.mode === 'login' ? 'register' : 'login');
    $('loginError').classList.add('hidden');
  });

  $('logoutButton').addEventListener('click', () => {
    void logout();
  });

  $('menuButton').addEventListener('click', toggleSidebar);
  $('sidebarBackdrop').addEventListener('click', closeSidebar);

  $('createRoomForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = $('newRoomInput').value.trim();
    if (!name) return;
    createRoom(name);
    $('newRoomInput').value = '';
  });

  $('newDmForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const peerEmail = $('newDmInput').value.trim().toLowerCase();
    if (!peerEmail) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(peerEmail)) {
      showToast('Please enter a valid email address');
      return;
    }
    if (peerEmail === state.email) {
      showToast('You cannot DM yourself');
      return;
    }
    openDm(peerEmail);
    $('newDmInput').value = '';
  });

  $('messageForm').addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage();
  });

  $('messageInput').addEventListener('input', () => {
    const hasText = $('messageInput').value.trim().length > 0;
    emitTyping(hasText);
  });

  $('leaveButton').addEventListener('click', leaveRoom);

  $('emailInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      $('loginForm').dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });

  // Auto-login if a token is stored from a previous session.
  const storedToken = localStorage.getItem(TOKEN_KEY);
  if (storedToken) {
    state.token = storedToken;
    $('loginOverlay').classList.add('hidden');
    $('app').classList.remove('hidden');
    connect();
  }
})();
