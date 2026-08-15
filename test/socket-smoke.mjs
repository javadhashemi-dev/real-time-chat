import { io } from 'socket.io-client';

const URL = process.env.URL ?? 'http://localhost:3000';
const results = [];
const sockets = [];
let failed = false;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed = true;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`,
  );
}

async function api(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function register(email, password) {
  const res = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password },
  });
  return { status: res.status, data: await res.json() };
}

async function login(email, password) {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  return { status: res.status, data: await res.json() };
}

function connect(token) {
  return new Promise((resolve, reject) => {
    const socket = io(URL, { auth: { token }, transports: ['websocket'] });
    sockets.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => {
      socket.close();
      reject(err);
    });
  });
}

function waitFor(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout waiting for ${event}`)),
      timeoutMs,
    );
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function connectExpectError(token) {
  return new Promise((resolve) => {
    const socket = io(URL, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    sockets.push(socket);
    socket.on('connect_error', (err) => {
      socket.close();
      resolve({ message: err.message });
    });
    socket.on('error', (data) => {
      socket.close();
      resolve(data);
    });
    socket.on('disconnect', () => resolve({ disconnected: true }));
    setTimeout(() => {
      socket.close();
      resolve({ timeout: true });
    }, 3000);
  });
}

async function main() {
  const stamp = Date.now();
  const ALICE = `alice-${stamp}@example.com`;
  const BOB = `bob-${stamp}@example.com`;
  const CAROL = `carol-${stamp}@example.com`;
  const PASSWORD = 'supersecret123';

  // auth REST
  const reg = await register(ALICE, PASSWORD);
  check(
    'register returns 201 + token',
    reg.status === 201 &&
      typeof reg.data.token === 'string' &&
      reg.data.user.email === ALICE,
  );

  const regDup = await register(ALICE, PASSWORD);
  check('duplicate register rejected', regDup.status === 409);

  const badLogin = await login(ALICE, 'wrongpassword');
  check('login with wrong password rejected', badLogin.status === 401);

  const badEmail = await login('missing@example.com', PASSWORD);
  check('login with unknown email rejected', badEmail.status === 401);

  const loginRes = await login(ALICE, PASSWORD);
  check(
    'login returns 200 + token',
    loginRes.status === 200 && typeof loginRes.data.token === 'string',
  );

  const shortPass = await register(`short-${stamp}@example.com`, 'short');
  check('short password rejected', shortPass.status === 400);

  const ALICE_TOKEN = reg.data.token;
  const BOB_REG = await register(BOB, PASSWORD);
  const BOB_TOKEN = BOB_REG.data.token;
  const CAROL_REG = await register(CAROL, PASSWORD);
  const CAROL_TOKEN = CAROL_REG.data.token;

  // REST rooms (public)
  const roomsRes = await fetch(`${URL}/api/rooms`);
  const rooms = await roomsRes.json();
  check('REST GET /api/rooms returns rooms', rooms.length >= 1);
  const roomId = rooms[0].id;

  const alice = await connect(ALICE_TOKEN);
  check(
    'alice connects (ready)',
    (await waitFor(alice, 'ready')).email === ALICE,
  );

  alice.emit('joinRoom', { roomId });
  const historyAlice = await waitFor(alice, 'history');
  check(
    'alice receives history',
    historyAlice.roomId === roomId && Array.isArray(historyAlice.messages),
  );

  const bob = await connect(BOB_TOKEN);
  bob.emit('joinRoom', { roomId });
  await waitFor(bob, 'history');

  // alice should see bob in the online list
  const usersUpdate = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('timeout users:update')),
      3000,
    );
    alice.on('users:update', (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
  check(
    'online users include bob',
    usersUpdate.users.includes(BOB),
    JSON.stringify(usersUpdate.users),
  );

  // bob sends a message, alice receives it
  const msgPromise = waitFor(alice, 'message:new');
  bob.emit('sendMessage', { roomId, content: 'Hello alice!' });
  const msg = await msgPromise;
  check(
    'message:new received with persisted content',
    msg.email === BOB && msg.content === 'Hello alice!' && msg.id,
    `${msg.email}: ${msg.content}`,
  );

  // history persists after reload
  const msgsRes = await fetch(`${URL}/api/rooms/${roomId}/messages`);
  const persisted = await msgsRes.json();
  check(
    'message persisted in DB (REST history)',
    persisted.some((m) => m.id === msg.id),
  );

  // typing indicator
  const typingPromise = waitFor(alice, 'typing');
  bob.emit('typing', { roomId, isTyping: true });
  const typing = await typingPromise;
  check(
    'typing event broadcast',
    typing.email === BOB && typing.isTyping === true,
  );

  // token required
  const anonRes = await connectExpectError(undefined);
  check(
    'connection without token rejected',
    typeof anonRes.message === 'string' || anonRes.disconnected === true,
    JSON.stringify(anonRes),
  );

  const badTokenRes = await connectExpectError('not-a-real-token');
  check(
    'connection with invalid token rejected',
    typeof badTokenRes.message === 'string' ||
      badTokenRes.disconnected === true,
    JSON.stringify(badTokenRes),
  );

  // a room created by another client is broadcast to everyone immediately
  const roomNewPromise = waitFor(alice, 'room:new');
  const createRes = await fetch(`${URL}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Broadcast-${Date.now()}` }),
  });
  const createdRoom = await createRes.json();
  const roomNew = await roomNewPromise;
  check(
    'room:new broadcast to connected clients',
    roomNew.id === createdRoom.id && roomNew.name === createdRoom.name,
    JSON.stringify(roomNew),
  );

  // bob leaves room -> alice sees updated users
  const leaveUsersPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('timeout users:update after leave')),
      3000,
    );
    alice.on('users:update', (data) => {
      if (!data.users.includes(BOB)) {
        clearTimeout(timer);
        resolve(data);
      }
    });
  });
  bob.emit('leaveRoom');
  const leaveUsers = await leaveUsersPromise;
  check(
    'users:update after leave excludes bob',
    !leaveUsers.users.includes(BOB),
  );

  // carol joins then disconnects outright -> alice sees updated users
  const carolJoinPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('timeout carol join users:update')),
      3000,
    );
    alice.on('users:update', (data) => {
      if (data.users.includes(CAROL)) {
        clearTimeout(timer);
        resolve(data);
      }
    });
  });
  const carol = await connect(CAROL_TOKEN);
  carol.emit('joinRoom', { roomId });
  await waitFor(carol, 'history');
  await carolJoinPromise;

  const discUsersPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('timeout users:update after disconnect')),
      3000,
    );
    alice.on('users:update', (data) => {
      if (!data.users.includes(CAROL)) {
        clearTimeout(timer);
        resolve(data);
      }
    });
  });
  carol.close();
  const discUsers = await discUsersPromise;
  check(
    'users:update after disconnect excludes carol',
    !discUsers.users.includes(CAROL),
  );

  // ---------- private messages ----------

  // trigger a fresh users:online broadcast by connecting a new user
  const onlinePromise = waitFor(alice, 'users:online');
  const DAVE = `dave-${stamp}@example.com`;
  const DAVE_REG = await register(DAVE, PASSWORD);
  const dave = await connect(DAVE_REG.data.token);
  const online = await onlinePromise;
  check(
    'users:online lists connected users',
    online.users.includes(ALICE) &&
      online.users.includes(BOB) &&
      online.users.includes(DAVE),
    JSON.stringify(online.users),
  );

  // alice opens a DM with bob -> empty history + a canonical pairKey
  const dmHistoryPromise = waitFor(alice, 'dm:history');
  alice.emit('openDm', { peerEmail: BOB });
  const dmHistory = await dmHistoryPromise;
  check(
    'openDm returns dm:history',
    dmHistory.peerEmail === BOB &&
      Array.isArray(dmHistory.messages) &&
      typeof dmHistory.pairKey === 'string',
    JSON.stringify(dmHistory.pairKey),
  );

  // bob sends a DM, alice receives it with the same pairKey
  const dmNewPromise = waitFor(alice, 'dm:new');
  bob.emit('sendDm', { peerEmail: ALICE, content: 'Secret DM for alice' });
  const dmNew = await dmNewPromise;
  check(
    'dm:new delivered to recipient',
    dmNew.message.senderEmail === BOB &&
      dmNew.message.recipientEmail === ALICE &&
      dmNew.message.content === 'Secret DM for alice' &&
      dmNew.pairKey === dmHistory.pairKey,
    `${dmNew.message.senderEmail} -> ${dmNew.message.recipientEmail}`,
  );

  // third party (dave) must not see the DM via REST
  const daveDmsRes = await api('/api/dms', { token: DAVE_REG.data.token });
  const daveDms = await daveDmsRes.json();
  check(
    'DM invisible to a third party',
    !daveDms.some((c) => c.peerEmail === ALICE || c.peerEmail === BOB),
    JSON.stringify(daveDms),
  );

  // REST conversations + history for the participants
  const dmsRes = await api('/api/dms', { token: ALICE_TOKEN });
  const dms = await dmsRes.json();
  check(
    'REST GET /api/dms lists conversations',
    dmsRes.status === 200 &&
      dms.some(
        (c) =>
          c.peerEmail === BOB &&
          c.lastMessage.content === 'Secret DM for alice',
      ),
    JSON.stringify(dms),
  );

  const dmMsgsRes = await api(`/api/dms/${encodeURIComponent(BOB)}/messages`, {
    token: ALICE_TOKEN,
  });
  const dmMsgs = await dmMsgsRes.json();
  check(
    'REST dm history persists',
    dmMsgsRes.status === 200 && dmMsgs.some((m) => m.id === dmNew.message.id),
  );

  // reopening the DM returns persisted history
  const dmHistory2Promise = waitFor(alice, 'dm:history');
  alice.emit('openDm', { peerEmail: BOB });
  const dmHistory2 = await dmHistory2Promise;
  check(
    'openDm returns persisted dm history',
    dmHistory2.messages.some((m) => m.id === dmNew.message.id),
  );

  // typing in a DM
  const dmTypingPromise = waitFor(alice, 'dm:typing');
  bob.emit('dm:typing', { peerEmail: ALICE, isTyping: true });
  const dmTyping = await dmTypingPromise;
  check(
    'dm:typing delivered to peer',
    dmTyping.email === BOB &&
      dmTyping.isTyping === true &&
      dmTyping.pairKey === dmHistory.pairKey,
  );

  // DM to an unknown user errors
  const unknownErrPromise = waitFor(alice, 'error');
  alice.emit('openDm', { peerEmail: 'ghost@example.com' });
  const unknownErr = await unknownErrPromise;
  check(
    'openDm for unknown user emits error',
    typeof unknownErr.message === 'string' &&
      /not found/i.test(unknownErr.message),
    JSON.stringify(unknownErr),
  );

  // DM to yourself is rejected
  const selfErrPromise = waitFor(alice, 'error');
  alice.emit('sendDm', { peerEmail: ALICE, content: 'to myself' });
  const selfErr = await selfErrPromise;
  check(
    'sendDm to self rejected',
    typeof selfErr.message === 'string',
    JSON.stringify(selfErr),
  );

  // REST /api/dms requires auth
  const unauthDms = await api('/api/dms', {});
  check('REST /api/dms requires auth', unauthDms.status === 401);

  dave.close();

  // logout revokes the token server-side (Redis-backed session)
  const logoutRes = await api('/api/auth/logout', {
    method: 'POST',
    token: CAROL_TOKEN,
  });
  check('logout returns 204', logoutRes.status === 204);

  alice.close();
  bob.close();

  console.log('\n--- SUMMARY ---');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`);
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
}

main().catch((err) => {
  console.error('TEST ERROR:', err);
  process.exit(1);
});
