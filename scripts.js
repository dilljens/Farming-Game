// Farming Game — all client logic (single flat file, no build step).
// Sections below run top-to-bottom at load; every function is top-level
// so any section can call any other. Pure math lives in pricing.js
// (tested), time helpers in game-time.js, backend adapter in backend.js.
//
// INDEX (line numbers drift — `grep -n "^// ---" scripts.js` refreshes):
//   Room lobby ........... ~52    identity, rooms, QR, host handoff
//   Christmas ............ ~660   $5k gift / $0 year-advance, year undo
//   Undo journal ......... ~780   pushUndoAction / undoLastAction + legs
//   Ledger ................ ~890   entries, totals, cash/loan math, interest
//   Net worth history .... ~1400   per-player history cache + seeding
//   Progress chart ....... ~1560   net-worth lines, hybrid $0–100k/log axis
//   Market ctx/prices .... ~1650   room snapshot -> computeMarketPrice
//   Game archive ......... ~1940   6-month local archive, chart selector
//   Roll/luck charts ..... ~2010   per-player dots + frequency + picker
//   Screens/view/theme ... ~2240   mobile tabs, view mode, night mode
//   Chart zoom ........... ~2400   wheel/pinch/pan + reset
//   Room wiring .......... ~2420   create/join/leave/claim-host/QR
//   Room setup ........... ~2470   scenarios, rules, tuning, econ numbers
//   Dice ................. ~3120   digital dice, roll tables, masking
//   Trades ................ ~3420   buy/sell/auction/bids/close/listener
//   Opex gate ............ ~5320   one bill per roll, win check on close
//   Reset ................ ~5920   room/global/self reset + performReset
//   Ledger edit .......... ~6080   fix past amounts/memos (no undo)
//   Buy modal ............ ~6740   down-payment financing, Uncle Burt
//   Init ................. ~6230+  DOMContentLoaded wiring (runs at load)
// Backend imports — local PostgREST adapter (same call surface as the
// Firebase SDK it replaces). See backend/AI_BACKEND.md. Point the game at
// another backend via localStorage 'fgBackendUrl' or window.FG_BACKEND_URL.
import { initializeApp } from './backend.js?v=20260907i';
import { getFirestore, collection, query, where, orderBy, limit, onSnapshot, doc, setDoc, deleteDoc, getDocs, getDoc } from './backend.js?v=20260907i';
import { getAuth, signInAnonymously, onAuthStateChanged } from './backend.js?v=20260907i';
import {
    asTimestamp,
    buildElapsedHistory,
    clampGameDuration,
    createGame,
    formatGameTime,
    gameElapsedMs,
    getTimeWindow,
    mergeHistoriesByPlayer,
    capHistoryPoints,
    MAX_HISTORY_POINTS,
    MIN_TIME_WINDOW_MS,
    normalizeGame,
    normalizeHistoryPoints
} from './game-time.js?v=20260907f';
import { RULE_KEYS, SCENARIOS, SCENARIO_KEYS, activeEcon, activeHarvest, applyScenario, boardMaxNetWorth, bulkMult, bulkNext, computeMarketPrice, marketBasis, normalizeEcon, normalizeHarvest, normalizeRules, normalizeTuning, scenarioName, shuffleRollsRandom, shuffledRolls, activeDoubles } from './pricing.js?v=20261004l';

// Backend selection lives in backend.js (localStorage 'fgBackendUrl' >
// window.FG_BACKEND_URL > http://localhost:3002). Firebase config
// retired with the Firestore cutover.
const backendConfig = {};

// Initialize backend client
const app = initializeApp(backendConfig);
const db = getFirestore(app);
const auth = getAuth(app);

// Wait for auth before doing any backend reads.
let resolveAuthReady;
const authReady = new Promise((resolve) => {
    resolveAuthReady = resolve;
});
onAuthStateChanged(auth, (user) => {
    if (user) resolveAuthReady(user);
});

// Local identity (UUID in localStorage) — no login, nothing to configure.
signInAnonymously(auth)
  .then(() => {
    console.log('Signed in with local identity', auth.currentUser?.uid);
  })
  .catch((error) => {
    console.error('Sign-in failed:', error);
  });

// --- Room lobby — mirrors imposterirl/src/lib/games.ts + src/app/lobby/[room_code]/page.tsx + RoomCodeDisplay.tsx ---
const STORAGE_KEY_ROOM_CODE = 'farmingGameRoomCode';
const roomCodeAtBoot = (() => {
    try { return localStorage.getItem(STORAGE_KEY_ROOM_CODE)?.toUpperCase() || null; }
    catch { return null; }
})();
let currentRoomCode = (() => {
    try {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get('room')?.toUpperCase().trim();
        if (fromUrl) return fromUrl;
        return localStorage.getItem(STORAGE_KEY_ROOM_CODE)?.toUpperCase() || null;
    } catch { return null; }
})();
let roomListenerUnsub = null;
let roomDocUnsub = null;
let roomQrVisible = false;
let currentRoomHostUid = null;
let isHost = false;

// Roomless trading rides on a shared system room ("global tavern").
// Lowercase on purpose: generated codes are A-Z only, so it can never
// collide with a real room, and the join box (which uppercases) can't open it.
const LOBBY_ROOM_CODE = 'lobby';
function tradeRoomCode() {
    return currentRoomCode || LOBBY_ROOM_CODE;
}

function getRoomJoinUrl(roomCode) {
    // GitHub Pages safe: https://dilljens.github.io/Farming-Game/?room=AB
    const basePath = window.location.pathname.replace(/index\.html$/, '');
    const base = basePath.endsWith('/') ? basePath : basePath + '/';
    return `${window.location.origin}${base}?room=${roomCode}`;
}

async function getRoomByCode(roomCode) {
    if (!roomCode) return null;
    const snap = await getDoc(doc(db, 'rooms', roomCode.toUpperCase()));
    return snap.exists() ? snap.data() : null;
}

// Exact copy of imposterirl/src/lib/games.ts:generateRoomCode — tries 2-char → 3-char → 4-char, A-Z, 50 attempts each
async function generateRoomCode() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const random = (len) => {
        let r = '';
        for (let i = 0; i < len; i++) r += chars.charAt(Math.floor(Math.random() * chars.length));
        return r;
    };
    for (const len of [2, 3, 4]) {
        const seen = new Set();
        for (let attempt = 0; attempt < 50; attempt++) {
            const code = random(len);
            if (seen.has(code)) continue;
            seen.add(code);
            const existing = await getRoomByCode(code);
            if (!existing) return code;
        }
    }
    return random(4);
}

async function createRoom(rules = {}) {
    const code = await generateRoomCode();
    try { await authReady; } catch {}
    const hostUid = auth.currentUser?.uid || null;
    const hostName = document.getElementById('editableUsername')?.innerText.trim() || 'Host';
    await setDoc(doc(db, 'rooms', code), {
        room_code: code,
        createdAt: new Date().toISOString(),
        last_activity_at: new Date().toISOString(),
        status: 'Lobby',
        hostUid,
        hostName,
        rules: normalizeRules(rules),
    });
    return code;
}

function roomErrorMessage(e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Firestore is retired: denials now come from PostgREST, so point at the
    // backend runbook instead of the Firebase console.
    if (e && (e.code === 'permission-denied' || /insufficient permissions/i.test(msg))) {
        return 'Room service blocked: the backend rejected this request. ' +
            'Check that the PostgREST service is up and backend/permissions.sql is applied, wait a minute, then retry.';
    }
    return msg;
}

function persistRoomCode(code) {
    currentRoomCode = code ? code.toUpperCase() : null;
    try {
        if (currentRoomCode) localStorage.setItem(STORAGE_KEY_ROOM_CODE, currentRoomCode);
        else localStorage.removeItem(STORAGE_KEY_ROOM_CODE);
    } catch {}
}

function updateRoomUi() {
    const display = document.getElementById('roomCodeDisplay');
    const big = document.getElementById('roomCodeBig');
    const qrBtn = document.getElementById('roomQrBtn');
    const input = document.getElementById('roomCodeInput');
    const joinBtn = document.getElementById('joinRoomBtn');
    const makeBtn = document.getElementById('createRoomBtn');
    const leaveBtn = document.getElementById('leaveRoomBtn');
    const status = document.getElementById('roomStatus');
    const joinUrlEl = document.getElementById('roomJoinUrl');
    const qrCodeText = document.getElementById('roomQrCodeText');
    const hostBadge = document.getElementById('hostBadge');
    const hostControls = document.getElementById('hostControls');
    const roomSettingsBtn = document.getElementById('roomSettingsBtn');
    const inRoom = !!currentRoomCode;
    if (big) big.textContent = currentRoomCode || '--';
    if (display) display.classList.toggle('hidden', !inRoom);
    if (qrBtn) qrBtn.classList.toggle('hidden', !inRoom);
    if (leaveBtn) leaveBtn.classList.toggle('hidden', !inRoom);
    // In a room, joining/making another room requires leaving first —
    // entering a new code mid-game would silently fork the board.
    if (input) input.classList.toggle('hidden', inRoom);
    if (joinBtn) joinBtn.classList.toggle('hidden', inRoom);
    if (makeBtn) makeBtn.classList.toggle('hidden', inRoom);
    if (input && currentRoomCode) input.value = currentRoomCode;
    if (status) {
        if (!currentRoomCode) status.textContent = 'No room — leaderboard is global. Create or join a 2-letter room.';
        else if (isHost) status.textContent = `In room ${currentRoomCode} — you are HOST — leaderboard is room-scoped. Leave to join or make another room.`;
        else status.textContent = `In room ${currentRoomCode} — leaderboard is room-scoped. Leave to join or make another room.`;
    }
    if (hostBadge) hostBadge.classList.toggle('hidden', !isHost || !currentRoomCode);
    if (hostControls) hostControls.classList.toggle('hidden', !isHost || !currentRoomCode);
    // Room Settings is visible to everyone in the room (so guests can
    // verify the rules they play under), but only the host can change
    // anything: the form renders read-only for guests, enforced again on
    // save. The button label says which case you're in.
    if (roomSettingsBtn) {
        roomSettingsBtn.classList.toggle('hidden', !currentRoomCode);
        roomSettingsBtn.disabled = false;
        roomSettingsBtn.textContent = isHost ? 'Room Settings' : 'View Room Settings';
        roomSettingsBtn.title = isHost ? 'Edit settings for everyone in this room' : 'Read-only — only the host can change settings';
    }
    // Guests in a room get a visible way to become the host (take over / make the game theirs)
    const guestControls = document.getElementById('guestControls');
    if (guestControls) guestControls.classList.toggle('hidden', isHost || !currentRoomCode);
    if (qrCodeText) qrCodeText.textContent = currentRoomCode || '';
    if (joinUrlEl) joinUrlEl.textContent = currentRoomCode ? getRoomJoinUrl(currentRoomCode) : '';
    // QR wrap visibility is controlled by toggle, but hide when leaving
    if (!currentRoomCode && roomQrVisible) {
        roomQrVisible = false;
        const wrap = document.getElementById('roomQrWrap');
        if (wrap) { wrap.classList.add('hidden'); wrap.classList.remove('flex'); }
    }
    // also toggle global reset button host hint
    const resetBtn = document.getElementById('resetButton');
    if (resetBtn) {
        if (currentRoomCode && !isHost) resetBtn.title = 'Only host can reset the room';
        else if (currentRoomCode && isHost) resetBtn.title = 'Reset this room (host only)';
        else resetBtn.title = 'Reset game';
    }
}

async function updateRoomQr(roomCode) {
    const wrap = document.getElementById('roomQrWrap');
    const img = document.getElementById('roomQrImg');
    if (!roomCode || !wrap || !img) return;
    const url = getRoomJoinUrl(roomCode);
    const joinUrlEl = document.getElementById('roomJoinUrl');
    if (joinUrlEl) joinUrlEl.textContent = url;
    try {
        // Self-hosted generator (vendor/qrcode.js). Remote fallback kept in
        // case the vendored file ever fails to load.
        const makeQr = globalThis.qrcode;
        if (typeof makeQr === 'function') {
            const qr = makeQr(0, 'M');
            qr.addData(url);
            qr.make();
            img.src = qr.createDataURL(6, 4);
        } else {
            img.src = `https://api.qrserver.com/v1/create-qr-code/?size=256x256&data=${encodeURIComponent(url)}`;
        }
    } catch (e) {
        console.error('QR gen failed', e);
        img.src = `https://api.qrserver.com/v1/create-qr-code/?size=256x256&data=${encodeURIComponent(url)}`;
    }
}

async function joinRoom(code) {
    const upper = code.toUpperCase().trim();
    if (!upper) throw new Error('Enter a room code');
    const room = await getRoomByCode(upper);
    if (!room) throw new Error('Room not found');
    const previousRoom = (() => { try { return localStorage.getItem(STORAGE_KEY_ROOM_CODE)?.toUpperCase() || null; } catch { return null; } })();
    persistRoomCode(upper);
    if (previousRoom !== upper) await resetForRoomStart();
    const url = getRoomJoinUrl(upper);
    try { history.replaceState({}, '', url); } catch {}
    updateRoomUi();
    await updateRoomQr(upper);
    // touch activity
    try { await setDoc(doc(db, 'rooms', upper), { last_activity_at: new Date().toISOString() }, { merge: true }); } catch {}
    restartRoomListener();
    return room;
}

async function leaveRoom() {
    const leavingCode = currentRoomCode;
    const leavingWasHost = isHost;
    // host handoff — mirror imposterirl useLobby DELETE handling
    if (leavingCode && leavingWasHost && auth.currentUser) {
        try {
            const snap = await getDocs(query(collection(db, 'leaderboard'), where('roomCode', '==', leavingCode)));
            const candidates = [];
            snap.forEach(d => {
                if (d.id !== auth.currentUser.uid) {
                    const data = d.data();
                    candidates.push({ id: d.id, updatedAt: data.updatedAt?.toMillis ? data.updatedAt.toMillis() : new Date(data.updatedAt||0).getTime(), createdAt: data.createdAt||0 });
                }
            });
            if (candidates.length > 0) {
                // Most recently active first — the stalest presence must not inherit the room.
                candidates.sort((a,b)=> (b.updatedAt||0)-(a.updatedAt||0));
                const next = candidates[0];
                await setDoc(doc(db, 'rooms', leavingCode), { hostUid: next.id, last_activity_at: new Date().toISOString() }, { merge: true });
            }
        } catch (e) { console.warn('host handoff failed', e); }
    }
    persistRoomCode(null);
    isHost = false;
    currentRoomHostUid = null;
    try {
        const clean = window.location.pathname.replace(/index\.html$/, '');
        const base = clean.endsWith('/') ? clean : clean + '/';
        history.replaceState({}, '', `${window.location.origin}${base}`);
    } catch {}
    updateRoomUi();
    const wrap = document.getElementById('roomQrWrap');
    if (wrap) { wrap.classList.add('hidden'); wrap.classList.remove('flex'); }
    roomQrVisible = false;
    restartRoomListener();
}

// Any player in a room can become the host: claims hostUid on the room doc.
// If someone else is host, this takes over (with their client updating via listener).
async function claimHost() {
    const status = document.getElementById('roomStatus');
    if (!currentRoomCode) { if (status) status.textContent = 'Join or create a room first.'; return; }
    try { await authReady; } catch {}
    const myUid = auth.currentUser?.uid;
    if (!myUid) { if (status) status.textContent = 'Still signing in — try again in a second.'; return; }
    if (isHost) { if (status) status.textContent = `You are already host of ${currentRoomCode}`; return; }
    const hostName = document.getElementById('editableUsername')?.innerText.trim() || 'Host';
    await setDoc(doc(db, 'rooms', currentRoomCode), {
        hostUid: myUid,
        hostName,
        last_activity_at: new Date().toISOString(),
    }, { merge: true });
    currentRoomHostUid = myUid;
    isHost = true;
    updateRoomUi();
    if (status) status.textContent = `You are now HOST of room ${currentRoomCode} — leaderboard is room-scoped`;
}

function startRoomDocListener() {
    if (roomDocUnsub) { try { roomDocUnsub(); } catch {} roomDocUnsub = null; }
    if (!currentRoomCode) { isHost = false; currentRoomHostUid = null; updateRoomUi(); return; }
    const ref = doc(db, 'rooms', currentRoomCode);
    roomDocUnsub = onSnapshot(ref, (snap)=>{
        if (!snap.exists()) { isHost = false; currentRoomHostUid = null; updateRoomUi(); return; }
        const data = snap.data();
        currentRoomHostUid = data.hostUid || null;
        const myUid = auth.currentUser?.uid || null;
        // claim host if room has none (like imposterirl first player is_host=true)
        if (!currentRoomHostUid && myUid && currentRoomCode) {
            setDoc(ref, { hostUid: myUid, hostName: document.getElementById('editableUsername')?.innerText.trim() || 'Host' }, { merge: true }).catch(()=>{});
            currentRoomHostUid = myUid;
        }
        isHost = !!myUid && myUid === currentRoomHostUid;
        updateRoomUi();
        // Market rules ride the room doc; host edits propagate to everyone.
        currentRoomRules = normalizeRules(data.rules);
        try { updateScenarioBadge(); } catch {}
        refreshPriceCells();
        // Number settings (econ/harvest) also ride the room doc: re-derive
        // interest, buy bounds, and roll payouts so guests follow the host.
        try { updateTotals(); } catch {}
        // Fixed/shuffle mode switch: fixed mode restores the classic
        // order, shuffle mode keeps the live deal (re-dealt per payout).
        try {
            if (fixedRollsOn()) liveRollValues = baseRollOrder();
            else if (!liveRollValues || !Object.keys(liveRollValues).length) {
                liveRollValues = {};
                for (const k of Object.keys(BASE_ROLL_VALUES)) liveRollValues[k] = shuffleRollsRandom(BASE_ROLL_VALUES[k]);
            }
        } catch {}
        try { populateRollTable(); } catch {}
        // Room visibility rule rides the same doc: repaint so everyone
        // follows the host with no refresh.
        try { populateRollTable(); } catch {}
        // host reset signal — mirror imposterirl resetGameForNewRound via room doc
        const resetAt = data.lastHostResetAt;
        if (resetAt && !isHost) {
            try {
                const key = 'lastSeenHostResetAt_'+currentRoomCode;
                const seen = localStorage.getItem(key);
                if (seen !== resetAt) {
                    localStorage.setItem(key, resetAt);
                    // auto-reset local game for non-host players (like imposterirl players reset to Lobby)
                    performReset({ keepRoom: true });
                    const s = document.getElementById('roomStatus');
                    if (s) s.textContent = `Host reset room ${currentRoomCode}`;
                }
            } catch {}
        }
    }, (e)=> console.error('room doc listener', e));
}
function restartRoomListener() {
    if (roomListenerUnsub) { try { roomListenerUnsub(); } catch {} roomListenerUnsub = null; }
    if (tradeListenerUnsub) { try { tradeListenerUnsub(); } catch {} tradeListenerUnsub = null; }
    if (roomDocUnsub) { try { roomDocUnsub(); } catch {} roomDocUnsub = null; }
    if (authReady) authReady.then(() => { startFirestoreListener(); startTradeListener(); startRoomDocListener(); }).catch(()=>{});
    else { startRoomDocListener(); }
}

let purchaseMult = 1;
let gameClockTimer = null;

// Pay/gain modal state lives up here (not with the modal code below):
// updateActionButtonStates() reads payModeSelection during early page init,
// so these must be initialized before any init-time updateTotals() call.
let isGainMode = false;
let payModeSelection = { payType: 'total', perAcre: '100' };
let gainModeSelection = { payType: 'total', perAcre: '100' };

// Manual interest override: the Interest cell is tappable — typing a custom
// amount (card rulings, house rules) sticks until it is paid, then interest
// snaps back to the auto calculation (loan × host interest %).
let manualInterestOverride = null;

// Short on cash for a mandatory expense (per-acre pay, interest)? Borrow
// the $1,000 increment covering it — need $500 → $1,000 loan (pay, keep
// $500); need $1,500 → $2,000 loan (pay, keep $500). The loan lands as cash
// first (like the buy flow's shortfall) so the cash floor can't block the
// payment. Blocked by the debt cap. One undoable action covering every leg.
// (Declared up top: updateActionButtonStates() reads it during early page
// init, before this section of the file executes — same TDZ crash as
// payModeSelection before it.)
const EXPENSE_LOAN_STEP = 1000;
// Short-cash penalty loan: the expense rounded up to the $1,000 step, plus
// one more $1,000 of pure debt. Cash only ever sees the expense in and
// out — the borrower keeps nothing.
function expenseLoanAmount(expense) {
    return Math.ceil((Number(expense) || 0) / EXPENSE_LOAN_STEP) * EXPENSE_LOAN_STEP + EXPENSE_LOAN_STEP;
}

let leaderboardSaveTimer = null;
let leaderboardSaveGeneration = 0;
let leaderboardWriteQueue = Promise.resolve();

function invalidatePendingLeaderboardSaves() {
        leaderboardSaveGeneration += 1;
        if (leaderboardSaveTimer) clearTimeout(leaderboardSaveTimer);
        leaderboardSaveTimer = null;
}

function scheduleLeaderboardSave(totalWorth) {
        if (leaderboardSaveTimer) clearTimeout(leaderboardSaveTimer);
        leaderboardSaveTimer = setTimeout(() => {
                leaderboardSaveTimer = null;
                sendDataToServer(totalWorth, leaderboardSaveGeneration);
        }, 500);
}
// A failed or interrupted save must never go quietly stale (the board
// would freeze at the pre-change debt/cash). Retry shortly after a
// failure, and flush any pending save when the tab hides or closes.
let leaderboardSaveRetryTimer = null;
function sendCurrentTotalToServer() {
    try {
        const totalWorth = getCurrentTotalWorthFromDOM();
        if (totalWorth !== null) sendDataToServer(totalWorth, leaderboardSaveGeneration);
    } catch {}
}
function retryLeaderboardSaveSoon() {
    try {
        if (navigator.onLine === false) return; // 'online' listener flushes
        if (leaderboardSaveRetryTimer) return;
        leaderboardSaveRetryTimer = setTimeout(() => {
            leaderboardSaveRetryTimer = null;
            sendCurrentTotalToServer();
        }, 4000);
    } catch {}
}
function flushPendingLeaderboardSave() {
    try {
        if (!leaderboardSaveTimer) return;
        clearTimeout(leaderboardSaveTimer);
        leaderboardSaveTimer = null;
        sendCurrentTotalToServer();
    } catch {}
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingLeaderboardSave();
});
window.addEventListener('pagehide', () => { flushPendingLeaderboardSave(); });
// Offline queue banner: the game keeps working from the service-worker
// shell + localStorage ledger; board sync retries when the network
// returns (retry + 'online' flush below already handle the send side).
function paintOfflineBanner() {
    try {
        let el = document.getElementById('offlineBanner');
        const off = navigator.onLine === false;
        if (off && !el) {
            el = document.createElement('div');
            el.id = 'offlineBanner';
            el.setAttribute('role', 'status');
            el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:8px;background:#92400e;color:#fef3c7;padding:6px 14px;border-radius:9999px;font-size:12px;font-weight:700;z-index:70;box-shadow:0 2px 8px rgba(0,0,0,.3)';
            el.textContent = 'Offline — playing locally, will sync when reconnected';
            document.body.appendChild(el);
        } else if (!off && el) {
            el.remove();
            undoToast('Back online — board syncing');
        }
    } catch {}
}
window.addEventListener('online', paintOfflineBanner);
window.addEventListener('offline', paintOfflineBanner);
try { paintOfflineBanner(); } catch {}
window.addEventListener('online', () => {
    try {
        if (leaderboardSaveRetryTimer) { clearTimeout(leaderboardSaveRetryTimer); leaderboardSaveRetryTimer = null; }
        sendCurrentTotalToServer();
    } catch {}
});

function calculateNet() {
    const rows = document.querySelectorAll('#spreadsheet tr');

    rows.forEach((row, index) => {
        if (index === 0) return;
        if (row.classList.contains('highlight')) return;

        const netValueCell = row.querySelector('.net');
        if (!netValueCell) return;

        // Columns: 0 Assets, 1 Acres, 2 Qty, 3 Cost, 4 Net
        const acresCell = row.cells[1];
        const qtyCell = row.cells[2];
        const costCell = row.cells[3];
        const netCell = row.cells[4];

        if (!qtyCell || !costCell || !netCell) return;

        const qtyValueEl = qtyCell.querySelector('span.editable');
        const qtyRaw = (qtyValueEl ? qtyValueEl.textContent : qtyCell.innerText).replace(/,/g, '').trim();
        const qty = parseFloat(qtyRaw) || 0;
        // Cost cells show the live market quote for purchases, but holdings
        // are valued at their stable base price. Discounts/taxes change what
        // a new buy costs, never the player's net worth.
        const valuationCost = costCell.dataset.base !== undefined && costCell.dataset.base !== ''
            ? parseFloat(costCell.dataset.base)
            : parseFloat(((costCell.querySelector('.cost-price') || costCell).innerText || '').replace(/,/g, '').trim());
        const net = qty * (Number.isFinite(valuationCost) ? valuationCost : 0);

        netCell.textContent = numberWithCommasAndDecimals(net);

        const acresPerUnit = parseFloat(row.getAttribute('data-acres-per-unit') || '0') || 0;
        if (acresCell) {
            const assetType = row.cells[0].textContent.split(' ')[1]; // Get the asset type (Hay, Grain, etc.)
            const tractorQty = parseInt(document.querySelector('.qty-tractor').textContent) || 0;
            const harvesterQty = parseInt(document.querySelector('.qty-harvester').textContent) || 0;
            if (assetType === 'Tractor') {
                acresCell.textContent = "+" + (Math.min(tractorQty, 5) * 20) + "%";
            } else if (assetType === 'Harvester') {
                acresCell.textContent = "+" + (Math.min(harvesterQty, 5) * 20) + "%";
            } else if (assetType === 'Farm' || assetType === 'Ranch') {
                acresCell.textContent = numberWithCommasAndDecimals(qty * 10);
            } else if (acresPerUnit > 0) {
                let acresMultiplier = 1;
                acresCell.textContent = numberWithCommasAndDecimals(qty * acresPerUnit * acresMultiplier);
            } else {
                acresCell.textContent = '';
            }
        }
    });

    updateTotalAcres(); // Update total acres
    updateTotalWorth(true); // Update the total worth after net values are calculated (debounced save)
    if (typeof updateUpgradedRidgesDisplay === 'function') updateUpgradedRidgesDisplay();
}

function parseTransactionValue(rawValue) {
    if (rawValue === null || rawValue === undefined) return NaN;
    let s = String(rawValue).trim();
    if (!s) return NaN;

    // Normalize common input variants.
    s = s.replace(/[‐‑–—−－]/g, '-'); // dashes mobile keyboards produce (U+2010/2011/2013/2014/2212/FF0D)
    s = s.replace(/\$/g, '');
    s = s.replace(/\s+/g, '');

    // Support accounting parentheses: (1234) => -1234
    const parenMatch = s.match(/^\((.*)\)$/);
    if (parenMatch) s = '-' + parenMatch[1];

    s = s.replace(/,/g, '');

    // Support trailing sign: 1000- => -1000, 1000+ => 1000
    const trailingSign = s.match(/^(.*?)([+-])$/);
    if (trailingSign && trailingSign[1]) {
        s = (trailingSign[2] === '-' ? '-' : '') + trailingSign[1];
    }

    const n = Number(s);
    // Whole dollars only — the game has no cents, and displays round, so the
    // ledger must round too or totals and gating math silently disagree.
    return Number.isFinite(n) ? Math.round(n) : NaN;
}

// Optional memo typed alongside a manual cash/loan entry. Falls back to
// 'Manual entry' so quick-button taps (empty note box) still self-label.
function readManualNote(inputId) {
    try {
        const el = document.getElementById(inputId === 'cashInput' ? 'cashNoteInput' : 'loanNoteInput');
        const t = (el?.value || '').trim().slice(0, 60);
        if (el) el.value = '';
        return t || 'Manual entry';
    } catch { return 'Manual entry'; }
}
function handleTransaction(inputId, transactionClass, totalClass) {
    const inputElement = document.getElementById(inputId);
    if (inputElement && inputElement.value.trim() !== '') {
        const raw = inputElement.value;
        let newValue = parseTransactionValue(raw);
        if (!Number.isFinite(newValue)) {
            inputElement.value = '';
            sayStatus(`Couldn't read that as a number — try plain digits like 2000.`);
            return;
        }
        // Mobile sign: the −/+ segment decides the sign (phone keypads have
        // no minus key and the input is digits-only). A sign typed or pasted
        // into the text itself always wins over the segment.
        const hasTypedSign = /^\s*[-+(]/.test(raw) || /[+-]\s*$/.test(raw);
        if (!hasTypedSign) {
            const seg = document.querySelector(`.sign-seg[data-target="${inputId}"]`);
            const segSign = seg && seg.dataset.sign === '-' ? -1 : 1;
            newValue = segSign * Math.abs(newValue);
        }

        // Cash floor: reject negative cash entries that would go below $0
        if (transactionClass.includes('cash') && wouldGoNegativeCash(newValue)) {
            inputElement.value = '';
            showCashFloorWarning(newValue);
            return;
        }

        // Check loan limit for loan transactions
        if (transactionClass.includes('loan') && newValue > 0) {
            updateTotals();
            const currentLoanTotal = getCurrentLoanTotal();
            if (currentLoanTotal + newValue > debtCap()) {
                inputElement.value = '';
                sayStatus(`Debt cap $${debtCap().toLocaleString()} blocks +$${newValue.toLocaleString()} — current debt $${currentLoanTotal.toLocaleString()}. Pay down debt or ask the host to raise the cap.`);
                return;
            }
        }

        // Loan floor: manual repayments can't pay more than is owed (the
        // Pay Off Loan modal already caps itself; typed entries cap here).
        if (transactionClass.includes('loan') && newValue < 0) {
            updateTotals();
            const currentLoanTotal = getCurrentLoanTotal();
            if (currentLoanTotal <= 0) {
                inputElement.value = '';
                sayStatus('No loan to repay.');
                return;
            }
            if (currentLoanTotal + newValue < 0) {
                newValue = -currentLoanTotal;
                sayStatus(`Repayment capped at the $${currentLoanTotal.toLocaleString()} owed.`);
            }
        }

        const table = document.getElementById('financialTable');
        // Check for an existing empty transaction cell
        let emptyCellFound = false;
        const transactionCells = document.querySelectorAll(`.${transactionClass}`);
        for (let cell of transactionCells) {
            if (cell.textContent.trim() === '') {
                // cell.textContent = inputElement.value; // Use the empty cell for the new transaction
                // Transaction cells are no longer editable
                emptyCellFound = true;
                break;
            }
        }

        // // If no empty cell was found, create a new row
        if (!emptyCellFound) {
            const newRow = table.insertRow(); // Insert below the input cells
            createTransactionCell(newRow, 'cash-note', '', false); // Memo: what the cash move was for
            createTransactionCell(newRow, 'cash-transaction', '', false); // Empty, non-editable cell for alignment
            createTransactionCell(newRow, 'cash-total');
            createTransactionCell(newRow, 'loan-note', '', false); // Memo: what the loan move was for
            createTransactionCell(newRow, 'loan-transaction', '', false); // Empty, non-editable cell for alignment
            createTransactionCell(newRow, 'loan-total');
        }

        shiftAndInsertTransaction(inputId,transactionClass,newValue,readManualNote(inputId));
        // Manual entries (typed or quick-button) are single-leg undo actions.
        pushUndoAction({
            label: `Manual ${transactionClass.includes('cash') ? 'cash' : 'loan'} entry $${newValue.toLocaleString()}`,
            cash: transactionClass.includes('cash') ? 1 : 0,
            loan: transactionClass.includes('loan') ? 1 : 0
        });
        // Calculate the new total
        updateTotals();
        saveQuantitiesToLocalStorage();
        
        // Remove excess rows beyond 10 transactions
        // Row 0 = headers, Row 1 = instructions, Row 2 = transaction headers, Row 3+ = transactions
        const maxRows = 13; // 3 header rows + 10 transaction rows
        while (table.rows.length > maxRows) {
            table.deleteRow(table.rows.length - 1);
        }
        
        // Clear the input field after the transaction is added
        inputElement.value = '';
    }
}

let cashWarnTimer = null;
function showCashFloorWarning(attemptedAmount) {
    let toast = document.getElementById('cashFloorToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'cashFloorToast';
        toast.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:24px;background:#dc2626;color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;z-index:60;box-shadow:0 2px 8px rgba(0,0,0,.25);transition:opacity .3s;opacity:0;pointer-events:none;';
        document.body.appendChild(toast);
    }
    const needed = (attemptedAmount != null && Number.isFinite(attemptedAmount)) ? ` ($${Math.abs(attemptedAmount).toLocaleString()} needed)` : '';
    toast.textContent = `Not enough cash${needed} — balance can't go below $0`;
    toast.style.opacity = '1';
    clearTimeout(cashWarnTimer);
    cashWarnTimer = setTimeout(() => { toast.style.opacity = '0'; }, 2200);
}

// --- Christmas: a $5,000 cash gift that advances the player's own year ---
const CHRISTMAS_GIFT = 5000;
function updatePlayerYearLine() {
    try {
        const el = document.getElementById('playerYearLine');
        if (el) el.textContent = `Year ${Math.max(1, Math.floor(Number(data?.playerYear) || 1))}`;
    } catch {}
}
function performChristmas(gift = CHRISTMAS_GIFT) {
    // Cash gift lands as a normal ledger entry (totals, undo, saves, and
    // the leaderboard all follow), and the personal year advances by one.
    // A $0 gift is the "no present this year" button: year advances and a
    // $0 ledger entry records it, so both buttons leave a ledger trail.
    // A $0 add is a no-op in the ledger (parse gives 0, unshift still runs)
    // and can never trip the cash floor, so the entry always lands.
    const amount = Math.max(0, Math.round(Number(gift) || 0));
    updateTotals();
    data.playerYear = Math.max(1, Math.floor(Number(data?.playerYear) || 1)) + 1;
    const cashBefore = ledgerLen('cash');
    addCashTransactionValue(amount, amount > 0 ? 'Christmas gift' : 'Christmas (no gift)');
    updatePlayerYearLine();
    const added = ledgerLen('cash') - cashBefore;
    if (added > 0) {
        pushUndoAction({
            label: amount > 0
                ? `🎄 Christmas gift +$${amount.toLocaleString()} (Year ${data.playerYear})`
                : `🎄 Christmas (no gift) (Year ${data.playerYear})`,
            cash: added,
            loan: 0,
            year: 1
        });
        saveQuantitiesToLocalStorage();
        sayStatus(amount > 0
            ? `🎄 Merry Christmas! +$${amount.toLocaleString()} cash — now Year ${data.playerYear}.`
            : `🎄 No gift this year — now Year ${data.playerYear}.`);
    } else {
        // Defensive: $0/+$5,000 can't trip the cash floor today, but keep
        // the year undoable even if a future gate rejects the ledger write.
        pushUndoAction({
            label: `🎄 Christmas (no gift) (Year ${data.playerYear})`,
            cash: 0,
            loan: 0,
            year: 1
        });
        saveQuantitiesToLocalStorage();
        sayStatus(`🎄 No gift this year — now Year ${data.playerYear}.`);
    }
    // A new year resets the ×2 toggles: unselect Hay ×2 and Corn ×2 if
    // either is on (table tap states are left alone). Unchecking by hand
    // reuses each checkbox's own change handler, so paint, corn-row removal,
    // and repopulate all follow. Toast only when something actually cleared.
    try {
        let cleared = false;
        for (const id of ['dblHayBtn', 'dblCornBtn']) {
            const box = document.getElementById(id);
            if (box?.checked) { box.checked = false; box.dispatchEvent(new Event('change')); cleared = true; }
        }
        if (cleared) undoToast('🎄 New year — Hay ×2 and Corn ×2 toggles cleared');
    } catch {}
}
// Cash can never go below zero via spending. Epsilon absorbs float noise.
function wouldGoNegativeCash(numericValue) {
    return numericValue < 0 && (getCurrentCashTotal() + numericValue) < -0.005;
}

function addCashTransactionValue(amount, note) {
    if (!data.transactions) data.transactions = { cash: [], loan: [] };
    if (!Array.isArray(data.transactions.cash)) data.transactions.cash = [];
    if (!Array.isArray(data.transactions.loan)) data.transactions.loan = [];

    const numericValue = parseTransactionValue(amount);
    if (!Number.isFinite(numericValue)) return;

    // Cash floor: reject any spend that would take the balance below $0
    if (wouldGoNegativeCash(numericValue)) {
        showCashFloorWarning(numericValue);
        return;
    }

    data.transactions.cash.unshift(txEntry(numericValue, note));
    updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });
    updateTotals();
    saveQuantitiesToLocalStorage();
}

function addLoanTransactionValue(amount, note) {
    if (!data.transactions) data.transactions = { cash: [], loan: [] };
    if (!Array.isArray(data.transactions.cash)) data.transactions.cash = [];
    if (!Array.isArray(data.transactions.loan)) data.transactions.loan = [];

    const numericValue = parseTransactionValue(amount);
    if (!Number.isFinite(numericValue)) return;

    // Check loan limit for positive loan amounts
    if (numericValue > 0) {
        updateTotals();
        const currentLoanTotal = getCurrentLoanTotal();
        if (currentLoanTotal + numericValue > debtCap()) {
            sayStatus(`Debt cap $${debtCap().toLocaleString()} blocks the $${numericValue.toLocaleString()} loan — pay down debt or ask the host to raise the cap.`);
            return; // Refuse (programmatic and manual paths share this gate)
        }
    }

    data.transactions.loan.unshift(txEntry(numericValue, note));
    updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });
    updateTotals();
    saveQuantitiesToLocalStorage();
}

function undoToast(msg) {
    let toast = document.getElementById('undoToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'undoToast';
        toast.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:24px;background:#1f2937;color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;z-index:60;box-shadow:0 2px 8px rgba(0,0,0,.25);transition:opacity .3s;opacity:0;pointer-events:none;';
        document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.opacity = '1';
    clearTimeout(undoToast._t);
    undoToast._t = setTimeout(() => { toast.style.opacity = '0'; }, 2200);
}

function ensureActionLog() {
    if (!Array.isArray(data.actionLog)) data.actionLog = [];
    return data.actionLog;
}

// Record one undoable action. cash/loan are COUNTS of ledger lines the
// action added (derived from ledger lengths around the adds, so silently
// rejected adds — cash floor, debt cap — never create phantom undo legs).
// qty is {targetClass, delta}; ridge is {key, count} for ridge buys.
// rollId tags a payout collection with its roll-log id so undo pops the dot.
function pushUndoAction(action) {
    const cash = Math.max(0, Math.floor(Number(action.cash) || 0));
    const loan = Math.max(0, Math.floor(Number(action.loan) || 0));
    // A silently rejected add (cash floor, debt cap) leaves ledger lengths
    // unchanged — record nothing so undo never pops a no-op. Year-only
    // actions (e.g. $0 Christmas) are still recorded so the year can undo.
    // Payout collects also record nothing when no ledger line landed, so
    // Undo skips empty collects instead of popping the previous action.
    if (cash === 0 && loan === 0 && !action.qty && !action.ridge && !action.year) return;
    const log = ensureActionLog();
    log.push({
        t: Date.now(),
        label: String(action.label || 'action'),
        cash,
        loan,
        qty: action.qty || null,
        ridge: action.ridge || null,
        year: Math.max(0, Math.floor(Number(action.year) || 0)) || null,
        rollId: Number(action.rollId) || null
    });
    while (log.length > MAX_UNDO_ACTIONS) log.shift();
    // Persist immediately: many callers add their ledger legs (which save)
    // BEFORE pushing the undo entry, so without this a reload immediately
    // after an action could lose its Undo history.
    try { saveQuantitiesToLocalStorage(); } catch {}
}

function ledgerLen(which) {
    try { return data.transactions?.[which]?.length || 0; } catch { return 0; }
}

// Qty deltas apply inversely on undo (not snapshot restore) so edits made
// between the action and its undo (steppers, hand-typing) are preserved.
function applyQtyDelta(targetClass, delta) {
    const cell = document.querySelector(`.${targetClass}`);
    if (!cell || !Number.isFinite(delta) || delta === 0) return;
    const cur = parseInt(cell.textContent || '0', 10) || 0;
    const floor = targetClass === 'qty-cows' ? ranchBonusFloor() : 0;
    cell.textContent = String(Math.max(floor, cur + delta));
}

// Single undo entry point — both Cash and Loan headers call this. Pops the
// most recent ACTION (not ledger line) and reverses every leg of it: ledger
// lines are removed head-first (the action's lines are at the head exactly
// when it is the most recent action, which pop guarantees), then ridge
// ownership (floor first), then qty.
function undoLastAction() {
    const log = ensureActionLog();
    if (log.length === 0) {
        undoToast('Nothing to undo');
        return;
    }
    const a = log.pop();
    try {
        if (data.transactions) {
            if (Array.isArray(data.transactions.cash)) data.transactions.cash.splice(0, a.cash);
            if (Array.isArray(data.transactions.loan)) data.transactions.loan.splice(0, a.loan);
        }
        // Ridge revert BEFORE the qty delta: the floor drops first so undoing
        // a ridge buy lands back at the pre-buy qty instead of sticking at
        // the (old, higher) bonus floor.
        if (a.ridge && a.ridge.key) {
            const counts = normalizeRidgeCounts(data.ranchRidgeSelections);
            counts[a.ridge.key] = Math.max(0, (counts[a.ridge.key] || 0) - (Math.floor(Number(a.ridge.count) || 0)));
            data.ranchRidgeSelections = counts;
            data.ranchRidgeBonus = getRanchRidgeBonusFromSelections(counts);
        }
        if (a.qty && a.qty.targetClass) applyQtyDelta(a.qty.targetClass, -(Number(a.qty.delta) || 0));
        // Christmas advances the personal year; undoing it takes the year back.
        if (a.year) {
            data.playerYear = Math.max(1, (Math.floor(Number(data.playerYear) || 1) - Math.floor(Number(a.year) || 0)));
            updatePlayerYearLine();
        }
    } catch (err) {
        console.warn('undoLastAction failed to fully reverse', a, err);
    }
    updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });
    updateTotals();
    calculateNet();
    populateRollTable();
    updateUpgradedRidgesDisplay();
    saveQuantitiesToLocalStorage();
    // Rolls logged for the undone payout come out too: the payout's undo
    // entry carries the roll's id, so exactly that dot pops — other dots
    // (rolled-but-never-collected, pre-build entries without ids) stay put.
    try {
        if (a && Number(a.rollId)) {
            const before = rollLog.length;
            rollLog = rollLog.filter(r => !(r && Number(r.id) === Number(a.rollId)));
            if (rollLog.length !== before) {
                try { if (typeof data === 'object' && data) data.rolls = rollLog; } catch {}
                try { saveQuantitiesToLocalStorage(); } catch {}
                try { refreshRollCharts(); } catch {}
            }
        }
    } catch {}
    // Undoing below $1M re-arms the win celebration, so a re-cross
    // after a take-back still pops the win screen.
    try { if ((getCurrentTotalWorthFromDOM() || 0) < WIN_NET_WORTH) winCelebrated = false; } catch {}
    undoToast(`Undid: ${a.label}`);
}

// Stable ID for every ledger entry and roll log entry so backfill, sync,
// edits and undo can track individual entries instead of matching only
// values/notes. Uses crypto.randomUUID when available.
function newEntryId(prefix = 'tx') {
    try {
        if (globalThis.crypto?.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
    } catch {}
    const seq = (newEntryId._n = (newEntryId._n || 0) + 1);
    return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
// Ledger entries are {id, v, note} objects; legacy saves hold bare numeric
// strings, which read as valueless notes. txAmount/txNote normalize both.
function txEntry(value, note, id) {
    return {
        id: (id != null && String(id).trim()) ? String(id) : newEntryId('tx'),
        v: String(value),
        note: String(note || '')
    };
}
function txAmount(entry) {
    const raw = entry && typeof entry === 'object' ? entry.v : entry;
    return parseTransactionValue(raw);
}
function txNote(entry) {
    return entry && typeof entry === 'object' ? String(entry.note || '') : '';
}
function shiftAndInsertTransaction(inputId, transactionClass, numericValue, note) {
    // Get the value from the input
    const inputElement = document.getElementById(inputId);
    // Prefer the caller-computed value (handleTransaction applies the −/+
    // segment sign before this point); fall back to parsing the raw input.
    const parsed = Number.isFinite(numericValue) ? numericValue : parseTransactionValue(inputElement.value);

    // Check that the value is not empty
    if (Number.isFinite(parsed)) {
        // Determine which transaction type (cash or loan)
        const transactionType = transactionClass.includes('cash') ? 'cash' : 'loan';
        
        // Add new transaction to the beginning of the global data array
        data.transactions[transactionType].unshift(txEntry(parsed, note));

        // Render through the shared list renderer: it paints the amount AND
        // its memo (updating cells piecemeal left the Note column blank until
        // the next reload, so quick entries looked unsynced).
        updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });

        // Clear the input element
        inputElement.value = '';

        // After shifting values, recalculate the total
        updateTotals();

    }
}

// LEGACY DEAD PATHS — do not resurrect. Transactions only ever move through:
//   writers      -> data.transactions via txEntry(parsed, note)
//   display      -> updateTransactionLists (reads txAmount/txNote off the entries)
//   user edits   -> commitLedgerCell (Edit mode; ledger-leg positional, notes tagged)
//   undo         -> action log (ledger-leg counts only)
// syncDOMToData rebuilt amounts from raw cell text and guessed notes back by
// position — the exact desync this file used to suffer from. makeCellEditable
// edited cells in place with no note binding for the same reason. Both are
// retired; the ledger is the single source of truth.
function syncDOMToData() {
    console.warn('syncDOMToData is retired; ledger is source of truth');
}
function makeCellEditable(cell) {
    if (cell && cell.classList) cell.contentEditable = 'false';
}

// Call this function after creating a new transaction cell
function createTransactionCell(row, className, value = '', isEditable = false) {
    const cell = row.insertCell();
    cell.className = className;
    cell.textContent = value;
    if (isEditable) {
        makeCellEditable(cell);
    }
}

function getCurrentCashTotal() {
    if (data && data.transactions && Array.isArray(data.transactions.cash)) {
        return data.transactions.cash.reduce((sum, entry) => sum + (txAmount(entry) || 0), 0);
    }
    const cashTotalCell = document.querySelector('.cash-total');
    return cashTotalCell ? (parseTransactionValue(cashTotalCell.textContent) || 0) : 0;
}

function getCurrentLoanTotal() {
    if (data && data.transactions && Array.isArray(data.transactions.loan)) {
        return data.transactions.loan.reduce((sum, entry) => sum + (txAmount(entry) || 0), 0);
    }
    const loanTotalCell = document.querySelector('.loan-total');
    return loanTotalCell ? (parseTransactionValue(loanTotalCell.textContent) || 0) : 0;
}

// Debt ceiling, interest, and minimum down payment are host settings on the
// room doc (see roomEcon()); debtCap() is the live value, not a constant.
function getBuyBounds(totalCost) {
    const total = Number(totalCost) || 0;
    const cash = getCurrentCashTotal();
    const cap = debtCap();
    const debtRoom = Math.max(0, cap - getCurrentLoanTotal());
    const effective = cash + debtRoom;
    const downPct = roomEcon().downPct / 100;
    // Minimum down payment: max of host-set % of cost or amount needed to keep loan <= cap
    let min = Math.ceil(Math.max(total * downPct, Math.max(0, total - debtRoom)) / 100) * 100;
    min = Math.min(min, total);
    let max;
    let feasible;
    if (total <= 0) {
        max = 0;
        feasible = false;
    } else if (effective >= total) {
        // Cash covers part of it and debt room covers the rest: the full
        // range stays reachable, but positions above cash need borrowing
        // first — Confirm gates on actual cash, never on auto-borrow.
        max = total;
        feasible = max >= min;
    } else {
        max = Math.max(0, Math.floor(Math.min(cash, total) / 100) * 100);
        feasible = max >= min;
    }
    return { min, max, feasible, cash, debtRoom, effective };
}

function getCurrentInterestValue() {
    const interestCell = document.querySelector('.interest');
    return interestCell ? (parseFloat(String(interestCell.textContent).replace(/,/g, '')) || 0) : 0;
}

function setButtonDisabled(button, disabled) {
    if (!button) return;
    button.disabled = !!disabled;
    button.classList.toggle('is-disabled', !!disabled);
    button.setAttribute('aria-disabled', disabled ? 'true' : 'false');
}

// Interest-row buttons never use the `disabled` attribute: a disabled button
// swallows taps with zero feedback ("grayed out when it shouldn't"). They
// look gray via the same class but stay tappable, and the tap either pays
// or says exactly why not in the room status line.
function setTappableBtn(button, blocked, reason) {
    if (!button) return;
    button.disabled = false;
    button.classList.toggle('is-disabled', !!blocked);
    button.setAttribute('aria-disabled', blocked ? 'true' : 'false');
    if (reason) button.title = reason;
}
function sayStatus(msg) {
    const status = document.getElementById('roomStatus');
    if (status) status.textContent = msg;
}

function updateActionButtonStates() {
    const cashTotal = getCurrentCashTotal();

    // Pay Interest — when cash can't cover it, swap in the borrow button:
    // the $1,000 increment covering the interest.
    const payInterestBtn = document.getElementById('payInterestBtn');
    const borrowInterestBtn = document.getElementById('borrowInterestBtn');
    if (payInterestBtn) {
        const interest = getCurrentInterestValue();
        const short = interest > 0 && cashTotal < interest;
        payInterestBtn.classList.toggle('hidden', short && !!borrowInterestBtn);
        const blocked = !(interest > 0) || cashTotal < interest;
        setTappableBtn(
            payInterestBtn,
            blocked,
            !(interest > 0)
                ? (manualInterestOverride != null
                    ? 'Custom $0 interest pinned — tap Pay Interest to clear it and resume auto.'
                    : 'No interest due right now.')
                : `Needs $${interest.toLocaleString()} — cash $${cashTotal.toLocaleString()} is short. Borrow covers it.`
        );
        if (borrowInterestBtn) {
            borrowInterestBtn.classList.toggle('hidden', !short);
            if (short) {
                const loan = expenseLoanAmount(interest);
                const capOk = getCurrentLoanTotal() + loan <= debtCap();
                borrowInterestBtn.textContent = `Borrow $${loan.toLocaleString()} (covers $${interest.toLocaleString()})`;
                const reason = capOk
                    ? `Pays $${interest.toLocaleString()} interest now; the $${loan.toLocaleString()} loan is all debt — you keep $0`
                    : `Debt cap $${debtCap().toLocaleString()} blocks the $${loan.toLocaleString()} loan — pay down debt or ask the host to raise the cap.`;
                setTappableBtn(borrowInterestBtn, !capOk, reason);
            }
        }
    }

    // Pay Per Acre
    const payPerAcreBtn = document.getElementById('payPerAcreBtn');
    if (payPerAcreBtn) {
        const totalAcres = getTotalAcres();
        const disabled = cashTotal <= 0 || totalAcres <= 0;
        setButtonDisabled(payPerAcreBtn, disabled);
    }

    // Uncle Burt card (in the Buy modal, Hay only): disabled and dimmed when
    // the player can't cover the financing, with an honest title naming the
    // split.
    try { syncBurtInModal(); } catch {}
    // Short on cash — sits left of Pay Per Acre: pays the current pay-mode
    // total using a penalty loan in one tap when cash is short. When cash
    // already covers it, it just opens Pay Per Acre.
    const shortOnCashBtn = document.getElementById('shortOnCashBtn');
    if (shortOnCashBtn) {
        const total = currentPayPerAcreTotal();
        if (!(total > 0)) {
            shortOnCashBtn.title = 'Pick a pay option first (open Pay Per Acre)';
            setButtonDisabled(shortOnCashBtn, true);
        } else if (cashTotal >= total) {
            shortOnCashBtn.title = `Cash covers the $${total.toLocaleString()} — opens Pay Per Acre`;
            setButtonDisabled(shortOnCashBtn, false);
        } else {
            const loan = expenseLoanAmount(total);
            const capOk = getCurrentLoanTotal() + loan <= debtCap();
            shortOnCashBtn.title = capOk
                ? `Borrows $${loan.toLocaleString()} (covers $${total.toLocaleString()}, keeps $0) and pays it`
                : `Debt cap $${debtCap().toLocaleString()} blocks this loan`;
            setButtonDisabled(shortOnCashBtn, !capOk);
        }
    }

    // Gain Per Acre
    const gainPerAcreBtn = document.getElementById('gainPerAcreBtn');
    if (gainPerAcreBtn) {
        const totalAcres = getTotalAcres();
        const disabled = totalAcres <= 0;
        setButtonDisabled(gainPerAcreBtn, disabled);
    }

    // Pay Off Loan
    const payOffLoanBtn = document.getElementById('payOffLoanBtn');
    if (payOffLoanBtn) {
        const currentLoan = getCurrentLoanTotal();
        const disabled = cashTotal <= 0 || currentLoan <= 0;
        setButtonDisabled(payOffLoanBtn, disabled);
    }

    // Buy buttons: disabled unless the player can afford the true minimum
    // down payment (20% of cost, or more when near the $50k debt cap),
    // counting cash plus unused debt room. Gated on a SINGLE unit: the
    // modal is the gatekeeper for 2x (it downgrades when double is
    // unaffordable). Gating here on a stale 2x flag greyed buttons out
    // from under players who could afford one.
    document.querySelectorAll('button.buy-btn[data-asset]').forEach((btn) => {
        const row = btn.closest('tr');
        const costCell = row && row.cells ? row.cells[3] : null;
        const priceText = (costCell?.querySelector('.cost-price') || costCell)?.textContent || '';
        const unitCost = parseFloat(String(priceText).replace(/,/g, '')) || 0;
        const disabled = unitCost <= 0 || !getBuyBounds(unitCost).feasible;
        setButtonDisabled(btn, disabled);
    });
}

function updateTotals() {
    // Calculate totals from global data object, not localStorage
    // This ensures all entries contribute to the total, including newly added ones
    let cashTotal = 0;
    let loanTotal = 0;

    if (data && data.transactions) {
        // Sum all cash transactions from global data object
        cashTotal = data.transactions.cash.reduce((sum, entry) => {
            return sum + (txAmount(entry) || 0);
        }, 0);
        // Sum all loan transactions from global data object
        loanTotal = data.transactions.loan.reduce((sum, entry) => {
            return sum + (txAmount(entry) || 0);
        }, 0);
    }

    // Update the total cells
    const cashTotalCell = document.querySelector('.cash-total');
    if (cashTotalCell) {
        cashTotalCell.textContent = numberWithCommasAndDecimals(cashTotal);
    }

    const loanTotalCell = document.querySelector('.loan-total');
    if (loanTotalCell) {
        loanTotalCell.textContent = numberWithCommasAndDecimals(loanTotal);
    }

    // Update net cash, total worth, and interest after updating totals
    updateNetCash();
    updateTotalWorth(true);
    updateInterest();

    // Keep UI buttons in sync with affordability
    updateActionButtonStates();
}

function updateTotalAcres() {
    const rows = document.querySelectorAll('#spreadsheet tr');
    let totalAcres = 0;

    rows.forEach((row, index) => {
        if (index === 0) return;
        if (row.classList.contains('highlight')) return;

        const netCell = row.querySelector('.net');
        if (!netCell) return;

        const acresPerUnit = parseFloat(row.getAttribute('data-acres-per-unit') || '0') || 0;
        if (!(acresPerUnit > 0)) return;

        const qtyCell = row.cells[2];
        if (!qtyCell) return;
        const qtyValueEl = qtyCell.querySelector('span.editable');
        const qtyRaw = (qtyValueEl ? qtyValueEl.textContent : qtyCell.innerText).replace(/,/g, '').trim();
        const qty = parseFloat(qtyRaw) || 0;

        totalAcres += qty * acresPerUnit;
    });

    const totalAcresCell = document.querySelector('.total-acres');
    if (totalAcresCell) {
        totalAcresCell.textContent = numberWithCommasAndDecimals(totalAcres);
    }
}


function updateNetCash() {
    // Retrieve and parse the total cash and total loan values
    const cashTotalValue = parseFloat(document.querySelector('.cash-total').textContent.replace(/,/g, '') || 0);
    const loanTotalValue = parseFloat(document.querySelector('.loan-total').textContent.replace(/,/g, '') || 0);
    
    // Calculate net cash
    const netCash = cashTotalValue - loanTotalValue;

    // Update the net cash cell with formatted value
    const netCashCell = document.querySelector('.net-cash');
    if (netCashCell) {
        netCashCell.textContent = numberWithCommasAndDecimals(netCash);
    }
}


function updateInterest() {
    const interestCell = document.querySelector('.interest');
    if (!interestCell) return;
    // A typed-in amount wins until it is paid — never clobber mid-keystroke.
    if (manualInterestOverride != null) {
        if (document.activeElement !== interestCell) {
            interestCell.textContent = numberWithCommasAndDecimals(manualInterestOverride);
        }
        paintInterestCustom();
        return;
    }
    // Retrieve and parse the loan total value
    const loanTotalText = document.querySelector('.loan-total').textContent.replace(/,/g, '');
    // Convert to float and handle potential NaN if the text can't be converted
    const loanTotalValue = parseFloat(loanTotalText) || 0;

    // Calculate interest (host-set % of loan total), whole dollars — the game has no cents.
    const interestValue = Math.round(loanTotalValue * (roomEcon().interestPct / 100));

    // Update the interest cell with formatted value
    interestCell.textContent = numberWithCommasAndDecimals(interestValue);
    paintInterestCustom();
}

// A pinned custom amount gets an amber-tinted background + title so a $0
// never reads as a broken calc — it reads as what it is: your override,
// cleared by paying.
function paintInterestCustom() {
    const cell = document.querySelector('.interest');
    if (!cell) return;
    if (manualInterestOverride != null) {
        cell.style.background = '#fef3c7';
        cell.title = `Custom interest $${manualInterestOverride.toLocaleString()} — tap Pay Interest to settle, auto calc resumes`;
    } else {
        cell.style.background = '';
        cell.title = 'Tap to type a custom interest amount';
    }
}

// Tapping the Interest cell types a custom amount owed. It sticks (auto
// calc pauses) until Pay/Borrow Interest pays it, then auto resumes.
function wireManualInterestCell() {
    const cell = document.querySelector('.interest');
    if (!cell || cell.dataset.interestBound === '1') return;
    cell.dataset.interestBound = '1';
    cell.contentEditable = 'true';
    cell.title = 'Tap to type a custom interest amount';
    cell.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); cell.blur(); }
    });
    cell.addEventListener('input', () => {
        const v = parseFloat(String(cell.textContent).replace(/,/g, '')) || 0;
        manualInterestOverride = Math.max(0, Math.round(v));
        paintInterestCustom();
        updateActionButtonStates();
    });
    cell.addEventListener('blur', () => {
        const v = parseFloat(String(cell.textContent).replace(/,/g, '').trim());
        if (!Number.isFinite(v) || v < 0) {
            manualInterestOverride = null;
            updateInterest();
        } else {
            manualInterestOverride = Math.round(v);
            cell.textContent = numberWithCommasAndDecimals(manualInterestOverride);
        }
        updateActionButtonStates();
    });
}

function updateTotalWorth(sendData) {
    // Select all the net value cells
    const netValueCells = document.querySelectorAll('.net');
    let totalWorth = 0;

    // Sum all net value cell amounts
    netValueCells.forEach(cell => {
        totalWorth += parseFloat(cell.textContent.replace(/,/g, '')) || 0; // Remove any commas and parse to float
    });

    // Get the net cash value
    const netCashCell = document.querySelector('.net-cash');
    const netCashValue = netCashCell ? parseFloat(netCashCell.textContent.replace(/,/g, '')) || 0 : 0;

    // Add the net cash value to the total worth
    totalWorth += netCashValue;

    // Update the total worth cell
    const totalWorthCell = document.querySelector('.total-worth');
    if (totalWorthCell) totalWorthCell.textContent = numberWithCommasAndDecimals(totalWorth);
    // History is recorded on the debounced save (settled value), not here:
    // this runs mid-transaction (cash out before assets in), and those
    // transient states showed up as false dips/negatives on the chart.
    // Send the username and total worth to the server
    if (sendData) scheduleLeaderboardSave(totalWorth);
}

function sendDataToServer(totalWorth, generation = leaderboardSaveGeneration) {

    if (generation !== leaderboardSaveGeneration) return;

    const usernameCell = document.getElementById('editableUsername');
    const username = usernameCell.innerText.trim();

    // Check if username is valid
    if (username === '' || username === 'Enter name') {
        console.log('Invalid username, not sending data');
        return;
    }

    // Ensure user is authenticated
    if (!auth.currentUser) {
        console.log('User not authenticated, skipping save');
        return;
    }

    // Wait for stored history to be read before writing: setDoc replaces the
    // whole doc, so saving before seeding would wipe existing history points.
    ensureHistorySeeded().then(() => {
        if (generation !== leaderboardSaveGeneration || historySeedFailed) {
            console.log('Skipping leaderboard save: net worth history state unknown (will retry)');
            return;
        }
        sendDataToServerAfterSeed(totalWorth, username, generation);
    }).catch((err) => console.error('History seed wait failed:', err));
}

function sendDataToServerAfterSeed(totalWorth, username, generation) {
    if (generation !== leaderboardSaveGeneration || !auth.currentUser) return;

    const hayQty = parseInt(document.querySelector('.qty-hay')?.textContent || '0', 10) || 0;
    const grainQty = parseInt(document.querySelector('.qty-grain')?.textContent || '0', 10) || 0;
    const fruitQty = parseInt(document.querySelector('.qty-fruit')?.textContent || '0', 10) || 0;
    const farmCowsQty = parseInt(document.querySelector('.qty-farm')?.textContent || '0', 10) || 0;
    const ranchCowsQty = parseInt(document.querySelector('.qty-cows')?.textContent || '0', 10) || 0;
    const cowsQty = farmCowsQty + ranchCowsQty;
    const harvesterQty = parseInt(document.querySelector('.qty-harvester')?.textContent || '0', 10) || 0;
    const tractorQty = parseInt(document.querySelector('.qty-tractor')?.textContent || '0', 10) || 0;

    const loanTotalCell = document.querySelector('.loan-total');
    const debt = loanTotalCell ? (parseFloat(loanTotalCell.textContent.replace(/,/g, '')) || 0) : 0;

    const cash = getCurrentCashTotal();

    recordHistoryPoint(totalWorth);
    // Ledger is the durable roll record; make sure the chart series includes
    // every "Hay roll 5" entry even if a past client only wrote the ledger.
    syncRollLogFromLedger();
    // Guarantee every persisted ledger entry and roll entry carries a unique id.
    try {
        if (data.transactions) {
            data.transactions.cash = normalizeLedger(data.transactions.cash, []);
            data.transactions.loan = normalizeLedger(data.transactions.loan, []);
        }
    } catch {}
    try { ensureRollLogIds(); syncRollLogFromLedger(); } catch {}

    const payload = {
        username: username,
        networth: totalWorth,
        debt: debt,
        cash: cash,
        hay: hayQty,
        grain: grainQty,
        fruit: fruitQty,
        cows: cowsQty,
        farm: farmCowsQty,
        harvester: harvesterQty,
        tractor: tractorQty,
        history: Array.isArray(myHistoryCache) ? myHistoryCache : [],
        // Per-player roll log: every player's own faces sync so the luck
        // chart can bin them individually. {t, v} mirrors the history format.
        rollLog: Array.isArray(rollLog) ? rollLog.slice(-500) : [],
        // Amounts + memos travel with the row so the ledger survives a device
        // switch. Only my own doc is written, so nothing leaks between players.
        transactions: {
            cash: Array.isArray(data.transactions?.cash) ? data.transactions.cash : [],
            loan: Array.isArray(data.transactions?.loan) ? data.transactions.loan : []
        },
        gameId: data.game.id,
        gameCreatedAt: data.game.createdAt,
        gameDurationMs: data.game.durationMs,
        roomCode: currentRoomCode || null,
        // Personal year (Christmas advances it) so the board can rank by
        // "which year are they in" instead of room code.
        playerYear: Math.max(1, Math.floor(Number(data.playerYear) || 1)),
        updatedAt: new Date()
    };

    // Serialize whole-document writes so an older save cannot finish after a
    // newer one. Reset increments the generation and makes queued old writes
    // no-ops before they can restore the previous game state.
    // Split-brain guard: stamp every write with the device's local clock.
    // A stale device coming back online with an older dirtyAt must not
    // clobber a fresher board — the backend keeps last-write-wins, so we
    // check the server's updatedAt first and rebase our local-only points
    // onto it instead of overwriting (see mergeRemoteLedger below).
    // Keep this timestamp local: it is not a column, and sending it makes
    // PostgREST reject the whole write (PGRST204 unknown column).
    const dirtyAt = Date.now();
    const userDocRef = doc(db, 'leaderboard', auth.currentUser.uid);
    leaderboardWriteQueue = leaderboardWriteQueue
        .then(async () => {
            if (generation !== leaderboardSaveGeneration) return;
            try {
                const snap = await getDoc(userDocRef);
                if (snap.exists()) {
                    const remote = snap.data() || {};
                    const remoteTs = Number(new Date(remote.updatedAt || 0).getTime());
                    // Another device (or a newer session here) wrote after
                    // our game started: adopt their ledger/history deltas
                    // rather than overwriting with our older snapshot.
                    if (Number.isFinite(remoteTs) && remoteTs > (dirtyAt - 1000) && remote.gameId !== data.game.id) {
                        try { mergeRemoteLedger(remote); } catch {}
                        return;
                    }
                }
            } catch {}
            return setDoc(userDocRef, payload);
        })
        .then(() => {
            if (generation === leaderboardSaveGeneration) console.log('Data saved to Firestore');
        })
        .catch((error) => {
            console.error('Error saving to Firestore:', error);
            // Dropped writes freeze the board at pre-change values: retry
            // shortly (a later local change would also save, but the player
            // may be done playing).
            if (generation === leaderboardSaveGeneration) retryLeaderboardSaveSoon();
        });

}

// --- Net worth history (feeds the leaderboard progress chart) ---
// Stored inside each player's leaderboard doc as history: [{t, v}, ...]
// MAX_HISTORY_POINTS is imported from game-time.js (shared with the cap helper).
const HISTORY_MIN_INTERVAL_MS = 0; // track every distinct networth change accurately (no time throttle)
let myHistoryCache = null;      // seeded from Firestore once auth is ready
let historySeedPromise = null;  // in-flight/complete seeding (retryable)
let historySeedFailed = false;  // true => don't write history (would wipe stored points)
let historySeedGeneration = 0;

function resetHistoryCacheForNewGame() {
    historySeedGeneration += 1;
    myHistoryCache = [];
    historySeedPromise = Promise.resolve();
    historySeedFailed = false;
}

function ensureHistorySeeded() {
    if (!historySeedPromise) {
        historySeedPromise = seedHistoryCache(historySeedGeneration);
    }
    return historySeedPromise;
}

// Does this device hold a real ledger yet? The fresh-game baseline is one
// $5,000 line per side with no memos — anything else is player data.
function hasLocalLedgerData() {
    try {
        const cash = data.transactions?.cash || [];
        const loan = data.transactions?.loan || [];
        const meaningful = (list) => list.some((e) => txNote(e) || Math.abs(txAmount(e) || 0) !== 5000)
            || list.length > 1;
        return meaningful(cash) || meaningful(loan);
    } catch { return false; }
}
// Pull the synced ledger for THIS game into an empty device.
function adoptSyncedLedger(storedData, isDifferentGame) {
    if (isDifferentGame) return;                 // stale row from an old game
    if (hasLocalLedgerData()) return;            // this device is authoritative
    const remote = storedData?.transactions;
    if (!remote || typeof remote !== 'object') return;
    const cash = normalizeLedger(remote.cash, []);
    const loan = normalizeLedger(remote.loan, []);
    if (cash.length === 0 && loan.length === 0) return;
    data.transactions = { cash, loan };
    saveQuantitiesToLocalStorage();
    updateTransactionLists({ cash, loan });
    updateTotals();
}
async function seedHistoryCache(generation) {
    if (!auth.currentUser) return;
    try {
        const snap = await getDoc(doc(db, 'leaderboard', auth.currentUser.uid));
        if (generation !== historySeedGeneration) return;
        const storedData = snap.data() || {};
        const storedGameId = storedData.gameId;
        const storedCreatedAt = asTimestamp(storedData.gameCreatedAt);
        const hasGameMetadata = Boolean(storedGameId) || Number.isFinite(storedCreatedAt);
        const isDifferentGame = !hasGameMetadata
            || (storedGameId && data.game?.id && storedGameId !== data.game.id)
            || (Number.isFinite(storedCreatedAt) && storedCreatedAt !== data.game?.createdAt);
        const stored = isDifferentGame ? [] : storedData.history;
        const storedPoints = capHistoryPoints(normalizeHistoryPoints(stored));
        // Merge instead of clobber: a debounced save may have recorded a
        // point before this read returned.
        if (Array.isArray(myHistoryCache) && myHistoryCache.length > 0) {
            const storedTs = new Set(storedPoints.map(p => p.t));
            const localOnly = myHistoryCache.filter(p => !storedTs.has(p.t));
            myHistoryCache = capHistoryPoints(normalizeHistoryPoints(storedPoints.concat(localOnly)));
        } else {
            myHistoryCache = storedPoints;
        }
        historySeedFailed = false;
        // Restore the synced ledger on a device that has none yet (fresh
        // install / browser): amounts and memos come back together. A device
        // that already has entries keeps them — this never overwrites play.
        try { adoptSyncedLedger(storedData, isDifferentGame); } catch {}
        try {
            if (!isDifferentGame) adoptRemoteRollLog(storedData.rollLog);
            syncRollLogFromLedger();
        } catch {}
    } catch (err) {
        if (generation !== historySeedGeneration) return;
        console.error('Error loading net worth history:', err);
        // Unknown stored state: block history writes until a later retry
        // succeeds, otherwise the next save would wipe stored points.
        historySeedFailed = true;
        historySeedPromise = null; // allow retry on the next save attempt
    }
}

function recordHistoryPoint(totalWorth) {
    if (!Array.isArray(myHistoryCache)) myHistoryCache = [];
    let now = Date.now();
    const last = myHistoryCache[myHistoryCache.length - 1];
    // Ensure monotonic timestamp if two changes land in same ms
    if (last && now <= last.t) now = last.t + 1;
    if (last && last.v === totalWorth) return;                  // unchanged value — no new point
    myHistoryCache.push({ t: now, v: totalWorth });
    myHistoryCache = capHistoryPoints(myHistoryCache);
}

  
// Function to update the leaderboard table with fetched data
function updateLeaderboardTable(data) {
    const leaderboardTable = document.getElementById('leaderboard');
    const tbody = leaderboardTable.querySelector('tbody');

    // Clear existing rows in the table body
    tbody.innerHTML = '';

    // Create a new row for each entry in the fetched data
    data.forEach(entry => {
        const row = document.createElement('tr');

        const usernameCell = document.createElement('td');
        usernameCell.textContent = entry.username;
        usernameCell.className = 'text-center';
        const entryRolls = Array.isArray(entry.rollLog) ? entry.rollLog : (Array.isArray(entry.rolls) ? entry.rolls : []);
        const luckText = luckScoreSuffix(entryRolls);
        const entryLuckInfo = luckInfoForRolls(entryRolls);
        const entryOdds = entryLuckInfo.n ? ` · ${luckOddsText(entryLuckInfo.score, entryLuckInfo.n)}` : '';
        const luckSpan = document.createElement('span');
        luckSpan.className = 'ml-1 text-xs font-normal opacity-70';
        luckSpan.textContent = `· ${luckText}${entryOdds}`;
        usernameCell.appendChild(luckSpan);
        usernameCell.title = `${entry.username} — ${luckText}${entryOdds ? ` · ${entryOdds}` : ''}`;

        const yearCell = document.createElement('td');
        const year = Math.max(1, Math.floor(Number(entry.playerYear) || 1));
        yearCell.textContent = `Year ${year}`;
        yearCell.className = 'text-center';

        const networthCell = document.createElement('td');
        networthCell.textContent = parseFloat(entry.networth ?? 0).toLocaleString('en-US'); // Format the number with commas
        networthCell.className = 'text-center';

        const debtCell = document.createElement('td');
        debtCell.textContent = parseFloat(entry.debt ?? 0).toLocaleString('en-US');
        debtCell.className = 'text-center';

        const cashCell = document.createElement('td');
        cashCell.textContent = parseFloat(entry.cash ?? 0).toLocaleString('en-US');
        cashCell.className = 'text-center';

        const hayCell = document.createElement('td');
        hayCell.textContent = (entry.hay ?? 0).toString();
        hayCell.className = 'text-center';

        const grainCell = document.createElement('td');
        grainCell.textContent = (entry.grain ?? 0).toString();
        grainCell.className = 'text-center';

        const fruitCell = document.createElement('td');
        fruitCell.textContent = (entry.fruit ?? 0).toString();
        fruitCell.className = 'text-center';

        const cowsCell = document.createElement('td');
        cowsCell.textContent = (entry.cows ?? 0).toString();
        cowsCell.className = 'text-center';

        // Append cells to the row
        row.appendChild(usernameCell);
        row.appendChild(yearCell);
        row.appendChild(networthCell);
        row.appendChild(cashCell);
        row.appendChild(debtCell);
        row.appendChild(hayCell);
        row.appendChild(grainCell);
        row.appendChild(fruitCell);
        row.appendChild(cowsCell);

        // Append the row to the table body
        tbody.appendChild(row);
    });
}

// --- Leaderboard progress chart (net worth over time, one line per player) ---

let progressChart = null;
let latestLeaderboardData = [];

// One stable palette for the whole game: name -> color, so a player reads the
// same colour on the net-worth line, the rolls-over-time dots, and the luck
// bins. Same roster => same colors on every client. 16 entries: 10+ player
// rooms never repeat a color. Hues step the wheel with alternating
// lightness so neighbours stay distinct in both light and dark mode.
const PLAYER_PALETTE = ['#2563eb', '#16a34a', '#f59e0b', '#a855f7', '#ec4899', '#14b8a6', '#0ea5e9', '#f43f5e', '#84cc16', '#f97316', '#06b6d4', '#eab308', '#7c3aed', '#db2777', '#059669', '#ea580c'];
function playerColor(name) {
    // Roster-order assignment (not a name hash): the caller passes the
    // player list and this name's index in it, so N players always get N
    // distinct colors. Falls back to the old name hash when no roster is
    // given (stable across clients for ad-hoc uses).
    const roster = playerColor._roster;
    const lookup = String(name ?? '?').trim() || '?';
    if (Array.isArray(roster)) {
        const i = roster.indexOf(lookup);
        if (i >= 0) return PLAYER_PALETTE[i % PLAYER_PALETTE.length];
    }
    const s = lookup;
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return PLAYER_PALETTE[h % PLAYER_PALETTE.length];
}
// Pin a roster so playerColor assigns distinct colours by position.
// All charts call pinCanonicalRoster so the same player gets the same colour
// everywhere regardless of board order (net-worth, rolls, and luck charts).
function pinPaletteRoster(usernames) {
    playerColor._roster = Array.isArray(usernames) ? usernames.map(u => String(u)) : null;
}
function canonicalRoster(entries) {
    const seen = new Set();
    const names = [];
    for (const entry of (Array.isArray(entries) ? entries : [])) {
        const raw = typeof entry === 'string' ? entry : entry?.username;
        const name = String(raw ?? '?').trim() || '?';
        if (seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b));
    return names;
}
// Pin ONE canonical (sorted, de-duplicated) roster for every chart.
function pinCanonicalRoster(entries) {
    const names = canonicalRoster(entries);
    if (names.length) pinPaletteRoster(names);
    return names;
}
// Keep the old name working: order-based index still maps into the palette.
function paletteColor(index, total) {
    const i = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
    return PLAYER_PALETTE[i % PLAYER_PALETTE.length];
}

function buildChartDatasets(data) {
    // One line per player per room: docs are merged first so a second device
    // (or a fresh anonymous sign-in) can't draw a twin line that folds over
    // the original. All lines share one uncompressed clock — like a stock
    // chart — instead of per-player inactivity squashing that shifts lines
    // sideways relative to each other.
    const merged = mergeHistoriesByPlayer(data);
    if (merged.length === 0) return [];
    // Use the canonical room roster when available so every chart shares the
    // same name -> colour map; fall back to the merged history names.
    if (!pinCanonicalRoster(data).length) pinCanonicalRoster(merged.map((g) => g.username));
    const start = Math.min(...merged.map((group) => group.gameCreatedAt));
    const ordered = [...merged].sort((a, b) =>
        String(a.username || '').localeCompare(String(b.username || ''), undefined, { sensitivity: 'base' }));
    return ordered.map((group, i) => {
        // Infinity buffer: true elapsed wall time, no gap compression.
        const elapsedHistory = buildElapsedHistory(group.history, start, Infinity);
        const color = playerColor(group.username);
        // Label by the player's year (matches the board's Year column).
        const src = (latestLeaderboardData || []).find((p) => (p.username || '') === group.username
            && ((p.roomCode ?? null) === (group.roomCode ?? null)));
        const year = Math.max(1, Math.floor(Number(src?.playerYear) || 1));
        const playerDocs = (latestLeaderboardData || []).filter((p) => (p.username || '') === group.username
            && ((p.roomCode ?? null) === (group.roomCode ?? null)));
        const playerRolls = playerDocs.flatMap((p) => Array.isArray(p.rollLog) ? p.rollLog : (Array.isArray(p.rolls) ? p.rolls : []));
        const luckText = luckScoreSuffix(playerRolls);
        const luckInfo = luckInfoForRolls(playerRolls);
        const oddsText = luckInfo.n ? ` · ${luckOddsText(luckInfo.score, luckInfo.n)}` : '';
        return {
            // y is pre-mapped through the hybrid worth axis (linear $0–100k,
            // log above) — Chart.js draws it as a plain linear scale.
            label: `${group.username} · ${luckText}${oddsText} (Y${year})`,
            data: elapsedHistory.map(point => ({ x: point.x, y: worthAxisPos(point.v) })),
            borderColor: color,
            backgroundColor: color,
            tension: 0, // straight segments: smoothing overshoots below zero on sharp moves
            pointRadius: 0,
            borderWidth: 2,
            fill: false,
            // Debt can push a line to $0 (the axis floor); bridge the gap
            // instead of breaking the line into fragments.
            spanGaps: true
        };
    });
}

function getChartWindowForDatasets(datasets) {
    return getTimeWindow((datasets || []).flatMap(dataset => dataset.data || []));
}

// Called on every leaderboard snapshot. Data is cached so the chart can be
// created lazily when the Chart view is first shown (a canvas created while
// hidden gets zeroed dimensions).
function updateProgressChart(data) {
    latestLeaderboardData = data;
    // Inline trade forms track who's online: refresh counterparties on every
    // snapshot (selection-preserving — refresh keeps the prior pick).
    try { refreshCustomBuySellers(); } catch {}
    try { refreshCustomSellBuyers(); } catch {}
    if (!progressChart || typeof Chart === 'undefined') return;
    const datasets = buildChartDatasets(data);
    progressChart.data.datasets = datasets;
    // Follow the live window unless the user has zoomed or panned; the Reset
    // button hands control back.
    const win = getChartWindowForDatasets(datasets);
    progressChart.$defaultWindow = win;
    const userZoomed = typeof progressChart.isZoomedOrPanned === 'function'
        ? progressChart.isZoomedOrPanned()
        : false;
    if (!userZoomed) {
        progressChart.options.scales.x.min = win.min;
        progressChart.options.scales.x.max = win.max;
    }
    progressChart.update('none');
}

// --- Market pricing: room-creator-selectable rules (rooms.rules JSONB) ---
// Prices derive from the polled leaderboard snapshot + local game clock, so
// every device computes identical prices with no server round trip. Owned
// holdings revalue at market: rewriting the Cost cells flows through net
// worth, the buy modal, and saves automatically. Player-to-player trades
// stay negotiated and are never adjusted.
let currentRoomRules = {};

// Host-tunable numbers ride the same room doc as the rule flags. Each group
// only applies when its checkbox is on (customecon/customharvest) —
// otherwise today's defaults, so unticked rooms play the standard game.
function roomEcon() {
    return activeEcon(currentRoomRules);
}
function roomDoubles() {
    return activeDoubles(currentRoomRules);
}
function roomHarvest() {
    return activeHarvest(currentRoomRules);
}
function debtCap() {
    return roomEcon().debtCap;
}

function marketBoard() {
    const rows = Array.isArray(latestLeaderboardData) ? latestLeaderboardData : [];
    if (currentRoomCode) return rows.filter((d) => (d.roomCode || '').toUpperCase() === currentRoomCode);
    return rows;
}

// Pause-aware room clock: the union of every board doc's history
// timestamps, so an hour-plus break with no room activity stops the game
// clock (and boom & bust) on every device at once.
function roomGameElapsed(now) {
    const g = (typeof data !== 'undefined' && data && data.game) || {};
    const times = [];
    for (const d of marketBoard()) {
        const h = Array.isArray(d.history) ? d.history : [];
        for (const p of h) times.push(p && p.t);
    }
    return gameElapsedMs(times, Number(g.createdAt), now);
}

function currentMarketCtx(asset) {
    const board = marketBoard();
    const players = board.length;
    const key = String(asset || '').toLowerCase();
    let total = 0;
    for (const d of board) total += Number(d[key] ?? 0) || 0;
    // Net-worth ranking for rubber-band (leader tax / trailer aid). Equal
    // net worth is a tie, not an arbitrary rank — ties stay neutral.
    const uid = (typeof auth !== 'undefined' && auth.currentUser) ? auth.currentUser.uid : null;
    const sorted = [...board].sort((a, b) => (Number(b.networth) || 0) - (Number(a.networth) || 0));
    const idx = uid ? sorted.findIndex((d) => d._id === uid) : -1;
    const tied = idx >= 0 && sorted.some((d, i) => i !== idx && Number(d.networth) === Number(sorted[idx].networth));
    const leaderNetWorth = sorted.length ? (Number(sorted[0].networth) || 0) : 0;
    // Room crop totals feed the demand balancer, the seasons clock, and
    // the boom & bust walks (same snapshot on every client, so every
    // device prices identically). Per-capita earned basis: starting
    // inventory stripped, remainder divided by players — room size stops
    // accelerating the market.
    const rawTotals = {};
    for (const k of ['hay', 'grain', 'fruit']) {
        let t = 0;
        for (const d of board) t += Number(d[k] ?? 0) || 0;
        rawTotals[k] = t;
    }
    const cropTotals = marketBasis(rawTotals, players);
    // Market cost is a room-wide quote, never personalized by local
    // inventory (estate uses room-average ownership). The one exception is
    // rubber-band: leader/trailer pricing is positional by design, and only
    // switches on once the room leader holds $70k+.
    const avgOwned = players > 0 ? total / players : 0;
    return {
        rules: normalizeRules(currentRoomRules),
        players,
        rank: idx < 0 || tied ? undefined : idx,
        leaderNetWorth,
        avgOwned,
        myOwned: avgOwned,
        totals: cropTotals,
        roomCode: currentRoomCode || ''
    };
}

function marketNote(asset) {
    try {
        const { mult, notes } = computeMarketPrice(1, asset, currentMarketCtx(asset));
        if (!notes.length) return '';
        const m = mult.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
        return ` Market ×${m} (${notes.join(' · ')})`;
    } catch { return ''; }
}

const MARKET_CELL_ASSETS = ['hay', 'grain', 'fruit', 'farm', 'cows', 'harvester', 'tractor'];

function refreshPriceCells() {
    let changed = false;
    for (const asset of MARKET_CELL_ASSETS) {
        const btn = document.querySelector(`.buy-btn[data-asset="${asset}"]`);
        const costCell = btn?.closest('tr')?.cells?.[3];
        if (!costCell) continue;
        const priceEl = costCell.querySelector('.cost-price') || costCell;
        const noteEl = costCell.querySelector('.market-note');
        if (costCell.dataset.base === undefined || costCell.dataset.base === '') {
            costCell.dataset.base = (priceEl.innerText || '').replace(/,/g, '').trim();
        }
        const base = parseFloat(costCell.dataset.base) || 0;
        if (!(base > 0)) continue;
        const { price, mult, notes } = computeMarketPrice(base, asset, currentMarketCtx(asset));
        const text = price.toLocaleString('en-US');
        if (priceEl.innerText.trim() !== text) {
            priceEl.innerText = text;
            changed = true;
        }
        // Per-crop modifiers + source, visible right under the price.
        if (noteEl) {
            const note = notes.length
                ? `Market ×${mult.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')} (${notes.join(' · ')})`
                : '';
            if (noteEl.textContent !== note) { noteEl.textContent = note; changed = true; }
        }
    }
    if (changed && typeof calculateNet === 'function') calculateNet();
}

function createProgressChart() {
    if (progressChart || typeof Chart === 'undefined') return;
    const canvas = document.getElementById('progressChart');
    if (!canvas) return;
    // Touch-first devices scroll the page with a vertical swipe. Registering
    // the zoom plugin's Hammer pan/pinch recognizers sets touch-action:none
    // on the canvas and swallows that swipe — charts became a dead zone on
    // phones. Keep wheel zoom on desktop; phones use the +/- zoom buttons.
    const touchFirst = (() => {
        try {
            return window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth <= 700;
        } catch { return false; }
    })();
    // chartjs-plugin-zoom (UMD) exposes itself as ChartZoom; register it so
    // wheel/pinch zoom and drag pan are available on the progress chart.
    if (typeof ChartZoom !== 'undefined') Chart.register(ChartZoom);
    // Archive selection: past games only have this player's own history.
    const src = (typeof currentChartSource === 'function') ? currentChartSource() : { current: true };
    let datasets = buildChartDatasets(latestLeaderboardData);
    if (!src.current) {
        const start = Number(data?.game?.createdAt) || Date.now();
        const pts = buildElapsedHistory(src.history || [], start, Infinity)
            .map((p) => ({ x: p.x, y: worthAxisPos(p.v) }));
        datasets = pts.length ? [{
            label: 'This game (past)', data: pts, borderColor: '#2563eb', backgroundColor: '#2563eb',
            tension: 0, pointRadius: 0, borderWidth: 2, fill: false, spanGaps: true
        }] : [];
    }
    const initialWindow = getChartWindowForDatasets(datasets);
    const ink = chartInk();
    const yRange = chartWorthRange(datasets);
    progressChart = new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'nearest', intersect: false },
            // Breathing room so the legend never sits on top of axis labels.
            layout: { padding: { top: 6, right: 8, bottom: 4, left: 4 } },
            plugins: {
                legend: {
                    position: 'bottom',
                    // Never hard-cap the legend: long name + luck labels wrap
                    // onto several rows on phones and a fixed cap clipped the
                    // last players off the canvas. The wrapper height is sized
                    // to leave the plot room for a wrapped legend.
                    labels: {
                        boxWidth: 12,
                        boxHeight: 12,
                        padding: 8,
                        usePointStyle: true,
                        font: { size: 11 },
                        color: ink.text
                    }
                },
                tooltip: {
                    backgroundColor: ink.tooltipBg,
                    titleColor: ink.tooltipText,
                    bodyColor: ink.tooltipText,
                    callbacks: {
                        title: (items) => items.length
                            ? `Game time ${formatGameTime(items[0].parsed.x)}`
                            : '',
                        // y is axis-mapped; show the real dollar value.
                        label: (item) => {
                            const v = Math.round(worthAxisValue(item.parsed.y));
                            const who = item.dataset?.label || '';
                            return ` ${who}: $${v.toLocaleString('en-US')}`;
                        }
                    }
                },
                zoom: {
                    pan: { enabled: !touchFirst, mode: 'x' },
                    zoom: {
                        wheel: { enabled: true },
                        pinch: { enabled: !touchFirst },
                        mode: 'x'
                    },
                    limits: {
                        x: {
                            min: 'original',
                            max: 'original',
                            minRange: MIN_TIME_WINDOW_MS
                        }
                    }
                }
            },
            scales: {
                x: {
                    type: 'linear',
                    min: initialWindow.min,
                    max: initialWindow.max,
                    title: { display: true, text: 'Game time since first change', color: ink.text },
                    ticks: {
                        maxTicksLimit: 6,
                        font: { size: 10 },
                        color: ink.text,
                        callback: (v) => formatGameTime(v)
                    },
                    grid: { display: false }
                },
                y: {
                    // Hybrid axis: linear $0–100k in even $25k steps
                    // (every game starts at $35k, spending can reach $0),
                    // logarithmic above. A pure log axis can't show $0 at
                    // all and flattened every opening move onto the floor.
                    type: 'linear',
                    min: 0,
                    max: worthAxisPos(yRange.max),
                    title: { display: true, text: 'Net worth (linear to $100k, log above)', color: ink.text },
                    ticks: {
                        font: { size: 10 },
                        color: ink.text,
                        // Compact ($1M, $250k) so wide values don't squeeze
                        // the plot off narrow phone screens.
                        callback: (v) => {
                            const n = worthAxisValue(v);
                            const a = Math.abs(n);
                            if (a >= 1000000) return `$${parseFloat((n / 1000000).toFixed(1))}M`;
                            if (a >= 1000) return `$${parseFloat((n / 1000).toFixed(1))}k`;
                            return `$${Math.round(n)}`;
                        }
                    },
                    // Human breakpoints rather than linear defaults.
                    afterBuildTicks: (axis) => {
                        axis.ticks = WORTH_TICKS
                            .filter((v) => v >= yRange.min && v <= yRange.max)
                            .map((v) => ({ value: worthAxisPos(v) }));
                    },
                    grid: { color: ink.grid }
                }
            }
        }
    });
    progressChart.$defaultWindow = initialWindow;
    // Belt-and-braces for iOS Safari: never leave the canvas as a scroll trap.
    try { if (touchFirst) canvas.style.setProperty('touch-action', 'pan-y', 'important'); } catch {}
}

// Log-axis breakpoints sized for this game: everyone starts at $35k and
// spending or debt can reach $0 — so the axis opens at zero. A linear
// $0–100k band in even $25k steps keeps the start and the early buys
// readable, then log-style steps to $1M+. Nobody's opening moves flatten
// onto a log floor, and nobody's bust flattens off the bottom either.
const CHART_FLOOR = 0;
const CHART_LINEAR_MAX = 100000;
const WORTH_TICKS = [0, 25000, 50000, 75000, 100000, 250000, 500000, 1000000, 2500000, 5000000];
const CHART_MIN_WORTH = 0;
const CHART_DEFAULT_MAX = 1000000;
// Piecewise position: linear $0–100k, then logarithmic above. Matches the
// tick layout so gridlines land exactly on the labels.
function worthAxisPos(v) {
    const n = Math.max(CHART_FLOOR, Number(v) || 0);
    if (n <= CHART_LINEAR_MAX) return (n - CHART_FLOOR) / (CHART_LINEAR_MAX - CHART_FLOOR);
    return 1 + Math.log10(n / CHART_LINEAR_MAX);
}
function worthAxisValue(pos) {
    const p = Number(pos) || 0;
    if (p <= 1) return CHART_FLOOR + p * (CHART_LINEAR_MAX - CHART_FLOOR);
    return CHART_LINEAR_MAX * Math.pow(10, p - 1);
}
function chartWorthRange(datasets) {
    // Datasets store axis-mapped y (linear $0–100k, log above) — unmap to
    // dollars before finding the peak.
    let peak = 0;
    for (const d of datasets || []) {
        for (const p of d.data || []) {
            const v = worthAxisValue(Number(p && p.y));
            if (Number.isFinite(v) && v > peak) peak = v;
        }
    }
    // Always show the full $1M board; grow in tidy steps if someone passes it.
    let max = CHART_DEFAULT_MAX;
    while (peak > max) max *= 2;
    return { min: CHART_MIN_WORTH, max };
}
// --- Past-game archive: every finished game's own history + rolls, so the
// Chart view can look back at earlier games on this device.
const GAME_ARCHIVE_KEY = 'fgGameArchive';
const GAME_ARCHIVE_MONTHS = 6;   // history window: the last six months of games
function archiveCutoff() {
    const d = new Date();
    d.setMonth(d.getMonth() - GAME_ARCHIVE_MONTHS);
    return d.getTime();
}
function readGameArchive() {
    try {
        const raw = JSON.parse(localStorage.getItem(GAME_ARCHIVE_KEY) || '[]');
        const cutoff = archiveCutoff();
        return (Array.isArray(raw) ? raw : []).filter((g) => {
            if (!g || !g.id) return false;
            const t = Number(g.createdAt) || new Date(g.createdAt || 0).getTime();
            return Number.isFinite(t) && t >= cutoff;   // last 6 months only
        });
    } catch { return []; }
}
function archiveCurrentGame() {
    try {
        const history = Array.isArray(myHistoryCache) ? myHistoryCache : [];
        const rolls = Array.isArray(rollLog) ? rollLog : [];
        if (!history.length && !rolls.length) return;
        const id = data?.game?.id || String(data?.game?.createdAt || '');
        if (!id) return;
        const list = readGameArchive().filter(g => g.id !== id);
        list.unshift({
            id,
            createdAt: data.game.createdAt,
            durationMs: data.game.durationMs,
            year: Math.max(1, Number(data.playerYear) || 1),
            history: history.slice(-600),
            rolls: rolls.slice(-500)
        });
        // Window, not a count: keep everything from the last six months.
        const cutoff = archiveCutoff();
        const kept = list.filter((g) => {
            const t = Number(g.createdAt) || new Date(g.createdAt || 0).getTime();
            return Number.isFinite(t) && t >= cutoff;
        });
        localStorage.setItem(GAME_ARCHIVE_KEY, JSON.stringify(kept));
    } catch {}
}
function currentChartSource() {
    const sel = document.getElementById('chartGameSelect');
    const id = sel?.value || 'current';
    if (id === 'current') return { current: true, history: myHistoryCache || [], rolls: rollLog || [] };
    const g = readGameArchive().find(x => x.id === id);
    return g ? { current: false, history: g.history || [], rolls: g.rolls || [] } : { current: true, history: myHistoryCache || [], rolls: rollLog || [] };
}
function fillChartGameSelect() {
    const sel = document.getElementById('chartGameSelect');
    if (!sel) return;
    const keep = sel.value || 'current';
    sel.innerHTML = '';
    const cur = document.createElement('option');
    cur.value = 'current';
    cur.textContent = 'This game';
    sel.appendChild(cur);
    readGameArchive().forEach((g, i) => {
        const opt = document.createElement('option');
        opt.value = g.id;
        const when = g.createdAt
            ? new Date(g.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
            : 'unknown date';
        opt.textContent = `${when} · Year ${g.year || 1}`;
        sel.appendChild(opt);
    });
    if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
}
// --- Roll charts: what came up over time, and the frequency bin.
let rollChart = null;
let rollFreqChart = null;
// Jitter-bucket key -> true face: dots are nudged so repeats stay visible,
// tooltips look the face up here instead of reading the nudged position.
const luckTrueFace = new Map();
const ROLL_LABELS = ['1', '2', '3', '4', '5', '6'];
function luckEntries() {
    const src = currentChartSource();
    if (src.current) {
        const data = latestLeaderboardData || [];
        if (!data.length) {
            const rolls = (rollLog || []).filter(r => Number(r.v) >= 1 && Number(r.v) <= 6);
            return rolls.length ? [{ username: myPlayerName(), rolls }] : [];
        }
        // Keep every rostered player — even zero-roll ones — so the chart
        // never silently drops someone (missing log reads as no data, not
        // as absent). Per-player filtering happens in fillLuckPlayerSelect.
        return data.map((d) => ({ username: d.username || '?', rolls: (d.rollLog || d.rolls || []).filter(r => Number(r.v) >= 1 && Number(r.v) <= 6) }));
    }
    const rolls = (src.rolls || []).filter(r => Number(r.v) >= 1 && Number(r.v) <= 6);
    return rolls.length ? [{ username: 'Archived rolls', rolls }] : [];
}
function luckFilterName() {
    try { return document.getElementById('luckPlayerSelect')?.value || 'all'; } catch { return 'all'; }
}
function fillLuckPlayerSelect(players) {
    const sel = document.getElementById('luckPlayerSelect');
    if (!sel) return;
    const keep = sel.value || 'all';
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = 'all';
    all.textContent = players.length > 1 ? `Everyone (${players.length})` : 'Everyone';
    sel.appendChild(all);
    const withRolls = players.filter(p => p.rolls.length > 0);
    const zeros = players.filter(p => p.rolls.length === 0);
    for (const p of [...withRolls, ...zeros]) {
        const opt = document.createElement('option');
        opt.value = p.username;
        opt.textContent = p.rolls.length ? `${p.username} (${p.rolls.length})` : `${p.username} (no rolls)`;
        sel.appendChild(opt);
    }
    sel.value = [...sel.options].some(o => o.value === keep) ? keep : 'all';
}
function luckScore(counts, ranks) {
    // Rank path (preferred): mean of each roll's 0..1 deal-relative
    // standing vs the 0.5 an average roll earns. Z-scored with the
    // uniform(0,1) SE = (1/sqrt(12)) / sqrt(n) — same ±2 rule of thumb
    // as the face path, but comparable across shuffles, rooms, and
    // payout scales. A lucky 4 that paid top counts as lucky.
    if (Array.isArray(ranks) && ranks.length) {
        const rs = ranks.filter(Number.isFinite);
        if (!rs.length) return 0;
        const avg = rs.reduce((a, b) => a + b, 0) / rs.length;
        const se = (1 / Math.sqrt(12)) / Math.sqrt(rs.length);
        if (!(se > 0)) return 0;
        return (avg - 0.5) / se;
    }
    const total = counts.reduce((a, b) => a + b, 0);
    if (!total) return 0;
    // Face fallback (fixed tables, pre-rank logs): z-score of the mean
    // face vs a fair die: (avg − 3.5) / SE, SE = 1.7078/sqrt(n).
    const avg = counts.reduce((a, c, i) => a + c * (i + 1), 0) / total;
    const DIE_SD = 1.707825127659933;
    const se = DIE_SD / Math.sqrt(total);
    if (!(se > 0)) return 0;
    return (avg - 3.5) / se;
}
function luckLabel(score, n) {
    if (!(n >= 5)) return 'too few rolls';
    if (score >= 2) return '🔥 Hot';
    if (score >= 1) return '😊 Lucky';
    if (score <= -2) return '🧊 Cold';
    if (score <= -1) return '😞 Unlucky';
    return 'Even';
}
function myPlayerName() {
    try {
        const n = (document.getElementById('editableUsername')?.innerText || '').trim();
        return n && n !== 'Enter name' ? n : 'You';
    } catch { return 'You'; }
}
// Compute one player's luck z-score from a roll list (same basis as the
// luck chart: deal-relative ranks when every roll has one, else faces).
function luckInfoForRolls(rolls) {
    const valid = (Array.isArray(rolls) ? rolls : []).filter(r => Number(r?.v) >= 1 && Number(r?.v) <= 6);
    const counts = [1, 2, 3, 4, 5, 6].map(v => valid.filter(r => Number(r.v) === v).length);
    const ranks = valid.map(r => Number(r.rank)).filter(Number.isFinite);
    const hasRanks = valid.length > 0 && ranks.length === valid.length;
    const score = hasRanks ? luckScore(counts, ranks) : luckScore(counts);
    return { score, n: valid.length, basis: hasRanks ? 'deal' : 'faces', counts };
}
// Compact score text shown beside the player's name in the main chart.
function luckScoreSuffix(rolls) {
    const info = luckInfoForRolls(rolls);
    if (!info.n) return 'luck —';
    return `luck ${info.score >= 0 ? '+' : ''}${info.score.toFixed(1)}`;
}
// High-accuracy erfc approximation (Numerical Recipes 6.2.2) for normal tails.
function erfcApprox(x) {
    const z = Math.abs(Number(x) || 0);
    const t = 1 / (1 + 0.5 * z);
    const ans = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
    return x >= 0 ? ans : 2 - ans;
}
// Odds for a luck z-score: one-sided chance of being this lucky (or hotter)
// for a positive score, or this unlucky (or colder) for a negative one.
// Both use P(Z >= |z|) = 0.5 * erfc(|z| / sqrt(2)).
function luckOneIn(score) {
    const tail = 0.5 * erfcApprox(Math.abs(Number(score) || 0) / Math.SQRT2);
    const p = Math.max(tail, 1e-12);
    return 1 / p;
}
function formatOneIn(n) {
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n >= 1e9) return '1 in >1B games';
    if (n >= 1e6) return `1 in ${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M games`;
    if (n >= 1000) return `1 in ${Math.round(n / 1000).toLocaleString('en-US')}k games`;
    if (n >= 100) return `1 in ${Math.round(n).toLocaleString('en-US')} games`;
    if (n >= 10) return `1 in ${Math.round(n)} games`;
    return `1 in ${n.toFixed(1)} games`;
}
function luckOddsText(score, n) {
    if (!(Number(n) > 0)) return '';
    // Use the displayed 1-decimal z so the odds always match the printed score.
    const shown = Number(Number(score).toFixed(1));
    return formatOneIn(luckOneIn(shown));
}
function refreshRollCharts() {
    const chartWrap = document.getElementById('leaderboardChartWrap');
    // Do not build charts while the Chart pane is hidden: a canvas created
    // at display:none starts at 0x0 (blank until a later resize on some
    // mobile browsers). Opening Chart calls this again when visible.
    if (chartWrap && chartWrap.classList.contains('hidden')) return;
    const src = currentChartSource();
    const ink = chartInk();
    const players = luckEntries();
    // Keep the same canonical name -> colour map as the net-worth chart so
    // a player's line, roll dots, and luck bars all share one colour.
    try {
        const rosterSource = (Array.isArray(latestLeaderboardData) && latestLeaderboardData.length)
            ? latestLeaderboardData
            : players;
        pinCanonicalRoster(rosterSource);
    } catch {}
    // Rolls over time: one dot per roll, y = face value.
    // Per-player luck: who is actually rolling hot? In the live game the roster
    // carries each player's own log (synced in their board doc); past archived
    // games only hold this device's rolls, so the chart says whose they are.

// Dots sit exactly on their face's line (y = face value). Same-timestamp
// repeats walk rightward in 45s steps so they read as a cluster, not
// one dot — the y never moves, so every dot stays on its line.
    const canvas1 = document.getElementById('rollChart');
    if (canvas1 && typeof Chart !== 'undefined') {
        fillLuckPlayerSelect(players);
        const only = luckFilterName();
        const shown = only === 'all' ? players : players.filter(p => p.username === only);
        const sets = shown.filter(p => p.rolls.length > 0).map((p) => {
            // Jitter key -> true face, so tooltips name the real roll.
            const dots = p.rolls.map((r, i) => {
                // Same-timestamp repeats walk rightward in time order so
                // they don't fold onto one pixel. The key counts how many
                // identical faces came before, so repeats that share a
                // timestamp still get distinct keys. Y stays exactly on
                // the face line — a 6 reads on the 6 line, always.
                const sibs = p.rolls.filter(q => q.v === r.v && q.t === r.t);
                const nth = Math.max(0, sibs.indexOf(r));
                luckTrueFace.set(p.username + '|' + r.t + '|' + r.v + '|' + nth, Number(r.v));
                return {
                    x: Number(r.t) + nth * 45000,
                    y: Number(r.v),
                    _rk: p.username + '|' + r.t + '|' + r.v + '|' + nth
                };
            });
            return {
            label: p.username,
            data: dots,
            backgroundColor: playerColor(p.username),
            pointRadius: 4,
            pointHoverRadius: 6
            };
        });
        // One line per face number: a single crisp rule exactly through
        // each integer, full-width, no legend entry, no tooltip — dots
        // draw on top. Lane quads and half-integer dividers were tried
        // and removed: they doubled every line and added clutter between
        // dots and their numbers. drawnOnChart keeps each line at z-order
        // 0 (below dots and grid) so anti-aliasing never stacks it into
        // a thicker-looking stroke where it crosses Chart.js's own lines.
        try {
            const xs = sets.flatMap(s => s.data.map(d => d.x));
            if (xs.length) {
                const lo = Math.min(...xs), hi = Math.max(...xs);
                const pad = Math.max(60000, (hi - lo) * 0.05);
                const dark = !!document.body?.dataset?.theme && document.body.dataset.theme === 'dark';
                for (let face = 1; face <= 6; face++) {
                    sets.unshift({
                        label: `— ${face}`,
                        data: [{ x: lo - pad, y: face }, { x: hi + pad, y: face }],
                        backgroundColor: 'transparent',
                        borderColor: dark ? 'rgba(214,194,152,0.85)' : 'rgba(62,42,18,0.65)',
                        borderWidth: 1,
                        pointRadius: 0,
                        pointHoverRadius: 0,
                        showLine: true,
                        tension: 0,
                        order: 0
                    });
                }
            }
        } catch {}
        if (!rollChart) {
            // X starts at the first dot: no dead gap between the y-axis
            // and the rolls (Chart.js pads linear axes by default).
            const firstX = (() => {
                try {
                    const xs = sets.flatMap(s => s.data.map(d => d.x));
                    return xs.length ? Math.min(...xs) : undefined;
                } catch { return undefined; }
            })();
            rollChart = new Chart(canvas1.getContext('2d'), {
                type: 'scatter',
                data: { datasets: sets.length ? sets : [{ label: 'no rolls yet', data: [] }] },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: {
                        legend: {
                            display: true,
                            labels: {
                                color: ink.text,
                                boxWidth: 12,
                                // Guide lines are visual aids, not data —
                                // keep them out of the legend.
                                filter: (item) => !String(item.text || '').startsWith('— ')
                            }
                        },
                        tooltip: {
                            backgroundColor: ink.tooltipBg, titleColor: ink.tooltipText, bodyColor: ink.tooltipText,
                            callbacks: {
                                // Dots are jittered so same-face repeats don't
                                // fold onto one pixel — show the true face.
                                // Guide lines carry no tooltip.
                                title: (items) => items.length
                                    ? `${items[0].dataset?.label || 'Roll'} — ${formatGameTime(items[0].parsed.x)}`
                                    : '',
                                label: (item) => {
                                    if (String(item.dataset?.label || '').startsWith('— ')) return '';
                                    const face = luckTrueFace.get(item.raw?._rk) ?? Math.round(item.parsed.y);
                                    return ` Rolled a ${face}`;
                                }
                            }
                        }
                    },
                    scales: {
                        x: { type: 'linear', min: firstX, ticks: { color: ink.text, maxTicksLimit: 5, callback: (v) => new Date(Number(v)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }, grid: { display: false } },
                        y: { min: 0.5, max: 6.5, ticks: { color: ink.text, stepSize: 1, autoSkip: false, callback: (v) => { const f = Math.round(Number(v)); return (f >= 1 && f <= 6) ? String(f) : ''; } }, grid: { display: false } }
                    }
                }
            });
        } else {
            rollChart.data.datasets = sets.length ? sets : [{ label: 'no rolls yet', data: [] }];
            // Keep x pinned to the first dot on refresh too (player
            // filter changes and new rolls move it; zoom/pan untouched).
            try {
                const xs = sets.flatMap(s => s.data.map(d => d.x));
                if (xs.length && rollChart.options.scales?.x) rollChart.options.scales.x.min = Math.min(...xs);
            } catch {}
            rollChart.options.scales.x.ticks.color = ink.text;
            rollChart.options.scales.y.ticks.color = ink.text;
            if (rollChart.options.plugins?.legend) rollChart.options.plugins.legend.display = sets.length > 1;
            rollChart.update('none');
        }
        if (rollChart && rollChart.options.plugins?.legend) {
            rollChart.options.plugins.legend.display = sets.length > 1;
            rollChart.update('none');
        }
    }
    // Luck: per-player frequency bins across faces 1-6 — the shape shows
    // who rolled hot (tall 5s/6s) vs cold. Caption carries the luck score
    // ((avg face − 3.5) / 2.5, so an honest die scores ~0). One dataset per
    // player, so the legend names them — playerColor keeps the bar, the
    // rolls dots, and the net-worth line the same color.
    const canvas2 = document.getElementById('rollFreqChart');
    if (canvas2 && typeof Chart !== 'undefined') {
        const only = luckFilterName();
        const shown = only === 'all' ? players : players.filter(p => p.username === only);
        const luckSets = shown.map((p) => {
            const { score, n: rollCount, basis, counts } = luckInfoForRolls(p.rolls);
            return { label: p.username, data: counts, backgroundColor: playerColor(p.username), score, n: rollCount, basis };
        });
        luckSets.sort((a, b) => b.score - a.score);
        if (!rollFreqChart) {
            rollFreqChart = new Chart(canvas2.getContext('2d'), {
                type: 'bar',
                data: { labels: ROLL_LABELS, datasets: luckSets.map(({ label, data, backgroundColor }) => ({ label, data, backgroundColor })) },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: {
                        legend: { display: true, labels: { color: ink.text, boxWidth: 12 } },
                        tooltip: {
                            backgroundColor: ink.tooltipBg, titleColor: ink.tooltipText, bodyColor: ink.tooltipText,
                            callbacks: {
                                title: (items) => items.length ? `Rolled a ${items[0].label}` : '',
                                label: (item) => ` ${item.dataset?.label || ''}: ${item.parsed.y} time${item.parsed.y === 1 ? '' : 's'}`
                            }
                        }
                    },
                    scales: {
                        x: { ticks: { color: ink.text }, grid: { display: false } },
                        y: { beginAtZero: true, ticks: { color: ink.text, precision: 0 }, grid: { color: ink.grid } }
                    }
                }
            });
        } else {
            rollFreqChart.data.datasets = luckSets.map(({ label, data, backgroundColor }) => ({ label, data, backgroundColor }));
            rollFreqChart.options.scales.x.ticks.color = ink.text;
            rollFreqChart.options.scales.y.ticks.color = ink.text;
            rollFreqChart.update('none');
        }
        try {
            // Single-player view with no rolls: say so instead of printing
            // a bare axis. Everyone-view with nobody rolled: same.
            // The score is a z-score: deal-relative when every roll has a
            // rank (lucky = beat the deal), face-based for fixed tables
            // and old history. Basis is named so mixed rooms read honestly.
            const cap = document.getElementById('rollFreqCaption');
            if (cap) {
                if (!luckSets.length) cap.textContent = 'No rolls logged yet.';
                else if (luckSets.length === 1 && luckSets[0].n === 0) cap.textContent = `${luckSets[0].label} has no rolls logged yet — roll the dice or pick Everyone.`;
                else cap.textContent = luckSets.filter(p => p.n > 0).map(p => {
                    const odds = luckOddsText(p.score, p.n);
                    return `${p.label}: ${luckLabel(p.score, p.n)} (${p.n} rolls, z ${p.score >= 0 ? '+' : ''}${p.score.toFixed(1)} vs ${p.basis === 'deal' ? 'avg deal' : 'avg die'}${odds ? ` · ${odds}` : ''})`;
                }).join('   ·   ') || 'No rolls logged yet.';
            }
        } catch {}
    }
}
document.getElementById('luckPlayerSelect')?.addEventListener('change', () => {
    try { refreshRollCharts(); } catch {}
});
document.getElementById('chartGameSelect')?.addEventListener('change', () => {
    // Rebuild the net-worth chart for the chosen game, then the roll charts.
    try { if (progressChart) { progressChart.destroy(); progressChart = null; } } catch {}
    try { createProgressChart(); } catch {}
    try { refreshRollCharts(); } catch {}
    undoToast(document.getElementById('chartGameSelect')?.value === 'current' ? 'Showing this game' : 'Showing an earlier game');
});

// Chart.js needs colors in JS (CSS can't reach the canvas): keep them in
// one place so light/night mode match the rest of the page.
function chartInk() {
    const dark = document.body?.dataset?.theme === 'dark';
    return dark
        ? { text: '#d1d5db', grid: 'rgba(156, 163, 175, 0.25)', tooltipBg: '#1f2937', tooltipText: '#f3f4f6' }
        : { text: '#374151', grid: 'rgba(156, 163, 175, 0.35)', tooltipBg: '#ffffff', tooltipText: '#111827' };
}
// Repaint an existing chart after a theme switch.
function repaintChartForTheme() {
    const ink = chartInk();
    const paint = (chart) => {
        if (!chart) return;
        const opt = chart.options || {};
        try {
            if (opt.plugins?.legend?.labels) opt.plugins.legend.labels.color = ink.text;
            if (opt.plugins?.tooltip) {
                opt.plugins.tooltip.backgroundColor = ink.tooltipBg;
                opt.plugins.tooltip.titleColor = ink.tooltipText;
                opt.plugins.tooltip.bodyColor = ink.tooltipText;
            }
            if (opt.scales?.x) {
                if (opt.scales.x.ticks) opt.scales.x.ticks.color = ink.text;
                if (opt.scales.x.title) opt.scales.x.title.color = ink.text;
            }
            if (opt.scales?.y) {
                if (opt.scales.y.ticks) opt.scales.y.ticks.color = ink.text;
                if (opt.scales.y.grid) opt.scales.y.grid.color = ink.grid;
            }
            chart.update('none');
        } catch {}
    };
    paint(progressChart);
    paint(rollChart);
    paint(rollFreqChart);
}
function showLeaderboardView(view) {
    const tableWrap = document.getElementById('leaderboardTableWrap');
    const chartWrap = document.getElementById('leaderboardChartWrap');
    const tableBtn = document.getElementById('showTableBtn');
    const chartBtn = document.getElementById('showChartBtn');
    if (!tableWrap || !chartWrap || !tableBtn || !chartBtn) return;

    const isChart = view === 'chart';
    tableWrap.classList.toggle('hidden', isChart);
    chartWrap.classList.toggle('hidden', !isChart);
    tableBtn.classList.toggle('active', !isChart);
    chartBtn.classList.toggle('active', isChart);
    tableBtn.setAttribute('aria-pressed', String(!isChart));
    chartBtn.setAttribute('aria-pressed', String(isChart));

    if (isChart) {
        createProgressChart(); // lazy: first switch to Chart view
        try { fillChartGameSelect(); } catch {}
        try { refreshRollCharts(); } catch {}
        // Force every canvas to the now-visible pane size (mobile Safari can
        // leave charts created in a hidden tab at their old 0x0 size).
        for (const ch of [progressChart, rollChart, rollFreqChart]) {
            if (!ch) continue;
            try { ch.resize(); ch.update('none'); } catch {}
        }
    }
}

document.getElementById('showTableBtn')?.addEventListener('click', () => showLeaderboardView('table'));
document.getElementById('showChartBtn')?.addEventListener('click', () => showLeaderboardView('chart'));

// --- Mobile screens: Board / Rolls / Property / Cash tabs ---
const SCREEN_KEYS = ['board', 'rolls', 'property', 'cash'];
function setScreen(name, opts = {}) {
    const key = SCREEN_KEYS.includes(name) ? name : 'property';
    for (const panel of document.querySelectorAll('[data-screen-panel]')) {
        panel.classList.toggle('screen-hidden', panel.dataset.screenPanel !== key);
    }
    for (const btn of document.querySelectorAll('#screenTabs button[data-screen]')) {
        btn.setAttribute('aria-selected', String(btn.dataset.screen === key));
    }
    try {
        if (!opts.skipSave) localStorage.setItem('fgScreen', key);
        if (!opts.skipHash && window.location.hash !== '#' + key) history.replaceState(null, '', '#' + key);
    } catch {}
    if (key === 'board') {
        try {
            const chartVisible = !document.getElementById('leaderboardChartWrap')?.classList.contains('hidden');
            if (chartVisible && typeof createProgressChart === 'function') createProgressChart();
            for (const ch of [progressChart, rollChart, rollFreqChart]) {
                if (!ch) continue;
                ch.resize(); ch.update('none');
            }
        } catch {}
    }

    syncTradeButtons(key);
    try { window.scrollTo({ top: 0, behavior: opts.instant ? 'auto' : 'smooth' }); } catch { window.scrollTo(0, 0); }
}
// Buy-from-player / Sell-to-player / Auction live outside the screen
// panels, so in mobile view they are only shown on the Property screen.
// Desktop always shows them (the panels all show at once there).
function syncTradeButtons() {
    // Trade buttons now sit beside the auction/offer board, so they follow the
    // board rather than being gated per screen. Kept as a hook for setScreen.
}
function currentScreenFromUrl() {
    const h = (window.location.hash || '').replace('#', '');
    if (SCREEN_KEYS.includes(h)) return h;
    try {
        const saved = localStorage.getItem('fgScreen');
        if (SCREEN_KEYS.includes(saved)) return saved;
    } catch {}
    return 'property';
}
// --- View mode: tabbed mobile vs full desktop ---
function currentViewMode() {
    try {
        const saved = localStorage.getItem('fgViewMode');
        if (saved === 'mobile' || saved === 'desktop') return saved;
    } catch {}
    try {
        if (window.matchMedia && window.matchMedia('(max-width: 700px)').matches) return 'mobile';
    } catch {}
    return 'desktop';
}
function applyViewMode(mode, opts = {}) {
    const m = mode === 'desktop' ? 'desktop' : 'mobile';
    const wasMobile = document.body?.dataset?.view === 'mobile';
    try { document.body.dataset.view = m; } catch {}
    const btn = document.getElementById('viewModeBtn');
    if (btn) btn.textContent = m === 'mobile' ? '🖥️ Desktop page' : '📱 Mobile tabs';
    try { paintFeedbackButtons(); } catch {}
    try { if (!opts.skipSave) localStorage.setItem('fgViewMode', m); } catch {}
    if (m === 'desktop') {
        for (const panel of document.querySelectorAll('[data-screen-panel]')) panel.classList.remove('screen-hidden');
        syncTradeButtons();
    } else {
        setScreen(currentScreenFromUrl(), { instant: true, skipSave: true, skipHash: true });
    }
    if (!opts.skipSave && wasMobile !== (m === 'mobile')) {
        undoToast(m === 'mobile' ? 'Tabbed view — switch screens with the tabs below' : 'Full page view — everything on one scroll');
    }
}
document.getElementById('viewModeBtn')?.addEventListener('click', () => {
    applyViewMode(currentViewMode() === 'mobile' ? 'desktop' : 'mobile');
});
// --- Night mode: light or dark, remembered per device. First visit follows
// the OS preference. Only flips paint (dataset hook + persisted choice).
function currentTheme() {
    try {
        const saved = localStorage.getItem('fgTheme');
        if (saved === 'dark' || saved === 'light') return saved;
    } catch {}
    try {
        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch {}
    return 'light';
}
function applyTheme(mode, opts = {}) {
    const m = mode === 'dark' ? 'dark' : 'light';
    const wasDark = document.body?.dataset?.theme === 'dark';
    try { document.body.dataset.theme = m; } catch {}
    const btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = m === 'dark' ? '☀️ Light mode' : '🌙 Dark mode';
    try { paintFeedbackButtons(); } catch {}
    try {
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', m === 'dark' ? '#111827' : '#5fd7a9');
    } catch {}
    try { repaintChartForTheme(); } catch {}
    try { if (!opts.skipSave) localStorage.setItem('fgTheme', m); } catch {}
    // Only announce a real user switch, never the initial paint.
    if (!opts.skipSave && wasDark !== (m === 'dark')) undoToast(m === 'dark' ? 'Night mode on' : 'Light mode on');
}
document.getElementById('themeBtn')?.addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
});
// ☰ Menu dropdown: display + feedback options in one place so the header
// stays at Game Reset + Extra Rules + Menu. Closes on select, outside tap,
// or Escape. Buttons keep their ids so existing wiring keeps working.
function paintFeedbackButtons() {
    try {
        const s = document.getElementById('soundBtn');
        if (s) s.textContent = `${feedbackEnabled('sound') ? '🔊' : '🔇'} Sound: ${feedbackEnabled('sound') ? 'on' : 'off'}`;
        const h = document.getElementById('hapticsBtn');
        if (h) h.textContent = `${feedbackEnabled('haptics') ? '📳' : '🚫'} Haptics: ${feedbackEnabled('haptics') ? 'on' : 'off'}`;
    } catch {}
}
function setMenuOpen(open) {
    const dd = document.getElementById('menuDropdown');
    const btn = document.getElementById('menuBtn');
    if (!dd || !btn) return;
    if (open) paintFeedbackButtons();
    dd.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(!!open));
}
document.getElementById('menuBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = document.getElementById('menuDropdown');
    setMenuOpen(!!dd?.classList.contains('hidden'));
});
document.getElementById('menuDropdown')?.addEventListener('click', (e) => {
    if (e.target.closest?.('#viewModeBtn,#themeBtn,#soundBtn,#hapticsBtn')) setMenuOpen(false);
});
document.getElementById('soundBtn')?.addEventListener('click', () => {
    try { localStorage.setItem('fgSound', feedbackEnabled('sound') ? 'off' : 'on'); } catch {}
    paintFeedbackButtons();
});
document.getElementById('hapticsBtn')?.addEventListener('click', () => {
    try { localStorage.setItem('fgHaptics', feedbackEnabled('haptics') ? 'off' : 'on'); } catch {}
    paintFeedbackButtons();
});
document.addEventListener('click', (e) => {
    if (!e.target.closest?.('#menuDropdown,#menuBtn')) setMenuOpen(false);
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setMenuOpen(false);
});
document.querySelectorAll('#screenTabs button[data-screen]').forEach((btn) => {
    btn.addEventListener('click', () => setScreen(btn.dataset.screen));
    btn.title = 'Alt+Z previous screen, Alt+X next screen';
});
// Alt+Z / Alt+X steps through the four screens in tab order (wraps).
// Code-based (not key-based) so Alt+Z is Alt+Z on every layout. Mobile
// swaps the visible panel; desktop smooth-scrolls to the panel.
function stepScreen(dir) {
    const order = SCREEN_KEYS;
    const mobile = document.body.dataset.view !== 'desktop';
    let idx;
    if (mobile) {
        idx = order.indexOf(currentScreenFromUrl());
    } else {
        idx = 0;
        const y = window.scrollY + window.innerHeight * 0.3;
        document.querySelectorAll('[data-screen-panel]').forEach((p, i) => {
            if (p.offsetTop <= y) idx = i;
        });
    }
    if (idx < 0) idx = 2;
    const next = order[(idx + dir + order.length) % order.length];
    if (mobile) {
        setScreen(next);
        return;
    }
    const panel = document.querySelector(`[data-screen-panel="${next}"]`);
    if (panel) {
        try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        catch { panel.scrollIntoView(); }
    }
    try { if (window.location.hash !== '#' + next) history.replaceState(null, '', '#' + next); } catch {}
    for (const btn of document.querySelectorAll('#screenTabs button[data-screen]')) {
        btn.setAttribute('aria-selected', String(btn.dataset.screen === next));
    }
}
document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code !== 'KeyZ' && e.code !== 'KeyX') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    e.preventDefault();
    stepScreen(e.code === 'KeyX' ? 1 : -1);
});
function refreshTabStatus() {
    // Guarded writes: the observer below watches the whole body, so an
    // unconditional textContent assignment re-triggers it forever (the
    // page froze in an infinite mutate-observe loop). Only write on change.
    // Cash here means cash on hand (the cash ledger total), not net cash.
    const worth = document.querySelector('.total-worth')?.textContent?.trim() || '0';
    const cashEl = document.querySelector('.cash-total')?.textContent?.trim() || '0';
    const nw = document.getElementById('tabNetWorth');
    const cs = document.getElementById('tabCash');
    const nv = `Net $${worth}`;
    const cv = `Cash $${cashEl}`;
    if (nw && nw.textContent !== nv) nw.textContent = nv;
    if (cs && cs.textContent !== cv) cs.textContent = cv;
}
try {
    new MutationObserver(refreshTabStatus).observe(document.body, { childList: true, subtree: true, characterData: true });
} catch {}
window.addEventListener('DOMContentLoaded', () => { applyViewMode(currentViewMode(), { skipSave: true }); applyTheme(currentTheme(), { skipSave: true }); refreshTabStatus(); }, { once: true });

// --- Chart zoom controls (chartjs-plugin-zoom) ---
function withZoomableChart(fn) {
    if (progressChart && typeof progressChart.zoom === 'function') fn(progressChart);
}

function resetChartZoom() {
    if (!progressChart || typeof progressChart.resetZoom !== 'function') return;
    progressChart.resetZoom();
    // Resume following the live window after a manual reset.
    const win = progressChart.$defaultWindow;
    if (win) {
        progressChart.options.scales.x.min = win.min;
        progressChart.options.scales.x.max = win.max;
    }
    progressChart.update('none');
}

document.getElementById('zoomInBtn')?.addEventListener('click', () => withZoomableChart(c => c.zoom(1.25)));
document.getElementById('zoomOutBtn')?.addEventListener('click', () => withZoomableChart(c => c.zoom(0.8)));
document.getElementById('resetZoomBtn')?.addEventListener('click', resetChartZoom);

// --- Room wiring — mirrors imposterirl lobby create/join + QR ---
async function initRoomFromUrl() {
    updateRoomUi();
    if (!currentRoomCode) return;
    try {
        const room = await getRoomByCode(currentRoomCode);
        if (!room) {
            document.getElementById('roomStatus').textContent = `Room ${currentRoomCode} not found`;
            persistRoomCode(null);
            updateRoomUi();
            return;
        }
        // URL joins can race DOMContentLoaded/localStorage restoration; only
        // reset after the saved farm has loaded, and only on room transition.
        if (document.readyState === 'loading') {
            await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
        }
        if (roomCodeAtBoot !== currentRoomCode) await resetForRoomStart();
        persistRoomCode(currentRoomCode);
        await updateRoomQr(currentRoomCode);
        document.getElementById('roomStatus').textContent = `Joined room ${currentRoomCode}`;
    } catch (e) { console.error('initRoom', e); }
}

document.getElementById('createRoomBtn')?.addEventListener('click', async () => {
    // Room setup screen first — the room (with its rules) is made on confirm.
    openRoomSetup();
});

async function finishMakeRoom(rules) {
    const btn = document.getElementById('createRoomBtn');
    const status = document.getElementById('roomStatus');
    if (btn) btn.disabled = true;
    if (status) status.textContent = 'Creating room…';
    try {
        const code = await createRoom(rules);
        persistRoomCode(code);
        currentRoomHostUid = auth.currentUser?.uid || null;
        isHost = !!currentRoomHostUid;
        await resetForRoomStart();
        try { history.replaceState({}, '', getRoomJoinUrl(code)); } catch {}
        updateRoomUi();
        await updateRoomQr(code);
        if (status) status.textContent = `Created room ${code} — share the code or QR`;
        restartRoomListener();
    } catch (e) {
        console.error(e);
        if (status) status.textContent = roomErrorMessage(e);
    } finally { if (btn) btn.disabled = false; }
}

// --- Room setup screen: scenario cards + rule checkboxes with descriptions
// + number sliders/boxes, all rendering from the pricing.js sources of truth.
// A preset fills the whole form; any hand edit flips the scenario to Custom.
const RULE_LABELS = {
    seasons: 'Seasons', rubberband: 'Rubber-band', estate: 'Estate', progestate: 'Progressive estate',
    balance: 'Balance', events: 'Boom&Bust', shufflerolls: 'Fixed rolls', showrolls: 'Show rolls', customecon: 'Economy', customharvest: 'Harvest'
};
const RULE_DESCRIPTIONS = {
    seasons: 'Prices start normal and walk up and down as the room harvests: each crop runs its own cycle sized by player count, peaking at +25%.',
    rubberband: 'Once the room leader passes $70k net worth, the leader pays extra and the trailer saves on everything. Individual prices stay shared — the discount applies room-wide off the average.',
    estate: 'Adds a shared surcharge: crops per unit and farms/equipment per unit owned past the starting grant, cattle per 2 head — all off room-average ownership.',
    progestate: 'Same base as Estate but the surcharge steepens past room-average+2: steps 1–2 at the tuned %, steps 3–4 double, step 5+ triple-plus. The leader\'s 8th farm costs ~2x the trailer\'s 3rd. Wins over Estate if both are ticked.',
    balance: 'Crowded crops cost up to $1,000 over base in $100 tickets; ignored ones discount the same way. Hay caps at $20k, fruit floors at $20k.',
    events: 'Each crop walks its own random path: every room harvest moves a crop ±$100, zero-sum across crops and capped. Over-held crops also drift down and under-held crops drift up ($100 tickets, up to ±$500).',
    shufflerolls: 'Fixed tables: roll 1 always pays worst, roll 6 best — same classic order every payout, no re-deal. Off (default) = shuffled tables, re-dealt after every collected payout.',
    showrolls: 'Show every payout on the roll table. Off = values stay masked (•••) until a player taps one. Applies to the whole room.',
    customecon: 'Enables your economy numbers below (unticked = $50k cap, 10% interest, 20% down).',
    customharvest: 'Enables your harvest numbers below (unticked = standard hay tiers and equipment bonus).'
};
let setupScenarioKey = 'standard';

// One slider per market rule, set at room creation. Strengths scale how
// hard seasons/balance bite (100% = classic); rubber-band sets the leader
// tax / trailer aid % (positional: leader pays extra, trailer saves);
// estate uses room-average ownership so every player gets the same quote;
// events sets the max walk swing %. Economy/Harvest have no row — their
// number groups below are the tuning.
const RULE_TUNING_SPECS = {
    seasons: { label: 'Effect strength', min: 0, max: 200, step: 10, def: 100, desc: 'How hard the harvest wave swings prices. 100% is classic; 0% holds everything at base.' },
    rubberband: { label: 'Leader tax / trailer aid', min: 0, max: 30, step: 1, def: 10, suffix: '%', desc: 'Positional pricing: the room leader pays extra, the trailer saves, everyone else pays base. Only switches on once the leader holds $70k+.' },
    estate: { label: 'Shared extra cost per unit', min: 0, max: 50, step: 5, def: 10, suffix: '%', desc: 'Adds the same surcharge to everyone: crops and farms/equipment per owned unit past the starting grant, cattle per 2 head, all off room-average ownership.' },
    progestate: { label: 'Base extra cost per unit', min: 0, max: 50, step: 5, def: 10, suffix: '%', desc: 'Base % for steps 1–2 over room average; steps 3–4 pay double, step 5+ pays 3.5x. Steepens the comeback slope for runaway leaders.' },
    balance: { label: 'Effect strength', min: 0, max: 200, step: 10, def: 100, desc: 'How hard demand pushes in $100 tickets (100% = up to ±$1,000). 0% silences it.' },
    events: { label: 'Max walk swing', min: 0, max: 50, step: 5, def: 50, suffix: '%', desc: 'Farthest a crop\u2019s walk may stray from base. Still zero-sum — one crop\u2019s boom is funded by the others\u2019 busts.' }
};

function tuningSlider(key) {
    return document.querySelector(`input[data-scope="setup"][data-tslider="${key}"]`);
}
function tuningInput(key) {
    return document.querySelector(`input[data-scope="setup"][data-tuning="${key}"]`);
}

function readSetupTuning() {
    const out = {};
    for (const key of Object.keys(RULE_TUNING_SPECS)) {
        const el = tuningInput(key);
        if (!el) continue;
        out[key] = el.value === '' ? 0 : Number(el.value);
    }
    return out;
}

function syncSetupTuning(rules) {
    const t = normalizeTuning(rules && rules.tuning);
    for (const key of Object.keys(RULE_TUNING_SPECS)) {
        const num = tuningInput(key);
        if (num) num.value = t[key];
        const slider = tuningSlider(key);
        if (slider) slider.value = t[key];
    }
    syncSetupTuningEnabled();
}

// A rule's slider only edits live while its box is ticked — unticked
// rules do nothing, same as the number groups below.
function syncSetupTuningEnabled() {
    document.querySelectorAll('input[data-setup-rule]').forEach((box) => {
        const on = !!box.checked;
        const num = tuningInput(box.dataset.setupRule);
        if (num) num.disabled = !on;
        const slider = tuningSlider(box.dataset.setupRule);
        if (slider) slider.disabled = !on;
    });
}

function bindSetupTuning() {
    document.querySelectorAll('input[data-scope="setup"][data-tslider]').forEach((slider) => {
        if (slider.dataset.tsliderBound) return;
        slider.dataset.tsliderBound = '1';
        const pair = tuningInput(slider.dataset.tslider);
        slider.addEventListener('input', () => { if (pair) pair.value = slider.value; });
        slider.addEventListener('change', () => { if (pair) pair.value = slider.value; markSetupCustom(); });
    });
    document.querySelectorAll('input[data-scope="setup"][data-tuning]').forEach((el) => {
        if (el.dataset.tuningBound) return;
        el.dataset.tuningBound = '1';
        el.addEventListener('input', () => {
            const s = tuningSlider(el.dataset.tuning);
            if (s && el.value !== '') s.value = el.value;
        });
        el.addEventListener('change', markSetupCustom);
    });
}

function setupScenarioRadio(key) {
    return document.querySelector(`input[name="setupScenario"][value="${key}"]`);
}

function renderSetupForm() {
    const sc = document.getElementById('setupScenarios');
    if (sc && !sc.dataset.rendered) {
        sc.innerHTML = '';
        for (const key of [...SCENARIO_KEYS, 'custom']) {
            const label = document.createElement('label');
            label.className = 'flex items-start gap-2 p-2 border border-gray-200 rounded-lg cursor-pointer hover:bg-gray-50 text-xs';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'setupScenario';
            radio.value = key;
            radio.className = 'mt-0.5';
            const body = document.createElement('span');
            const name = document.createElement('span');
            name.className = 'block font-bold text-gray-800';
            name.textContent = key === 'custom' ? 'Custom' : SCENARIOS[key].label;
            const blurb = document.createElement('span');
            blurb.className = 'block text-gray-500';
            blurb.textContent = key === 'custom'
                ? 'Your own mix — selected automatically when you tweak anything.'
                : SCENARIOS[key].blurb;
            body.appendChild(name);
            body.appendChild(blurb);
            label.appendChild(radio);
            label.appendChild(body);
            label.addEventListener('click', () => {
                // Radio change fires after click; defer so checked state lands.
                setTimeout(() => {
                    const picked = document.querySelector('input[name="setupScenario"]:checked')?.value;
                    if (picked && picked !== 'custom') applySetupScenario(picked);
                    else setupScenarioKey = 'custom';
                }, 0);
            });
            sc.appendChild(label);
        }
        sc.dataset.rendered = '1';
    }
    const rc = document.getElementById('setupRules');
    if (rc && !rc.dataset.rendered) {
        rc.innerHTML = '';
        for (const key of RULE_KEYS) {
            const card = document.createElement('div');
            card.className = 'p-2 border border-gray-200 rounded-lg text-xs';
            const top = document.createElement('label');
            top.className = 'flex items-start gap-2 cursor-pointer';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.dataset.setupRule = key;
            box.className = 'mt-0.5';
            const body = document.createElement('span');
            const name = document.createElement('span');
            name.className = 'block font-bold text-gray-800';
            name.textContent = RULE_LABELS[key] || key;
            const desc = document.createElement('span');
            desc.className = 'block text-gray-500';
            desc.textContent = RULE_DESCRIPTIONS[key] || '';
            body.appendChild(name);
            body.appendChild(desc);
            top.appendChild(box);
            top.appendChild(body);
            card.appendChild(top);
            const tune = RULE_TUNING_SPECS[key];
            if (tune) {
                const trow = document.createElement('div');
                trow.className = 'mt-2 pl-6';
                const head = document.createElement('span');
                head.className = 'flex items-center gap-1 font-medium text-gray-700';
                const tname = document.createElement('span');
                tname.textContent = tune.suffix ? `${tune.label} (${tune.suffix})` : tune.label;
                const info = makeInfoButton(tune.label);
                const tip = document.createElement('span');
                tip.className = 'info-tip hidden';
                tip.textContent = tune.desc;
                wireInfoButton(info, tip);
                head.appendChild(tname);
                head.appendChild(info);
                trow.appendChild(head);
                trow.appendChild(tip);
                const srow = document.createElement('span');
                srow.className = 'flex items-center gap-2 mt-1';
                const slider = document.createElement('input');
                slider.type = 'range';
                slider.min = String(tune.min);
                slider.max = String(tune.max);
                slider.step = String(tune.step);
                slider.value = String(tune.def);
                slider.dataset.tslider = key;
                slider.dataset.scope = 'setup';
                slider.className = 'flex-1';
                slider.setAttribute('aria-label', tune.label);
                const num = document.createElement('input');
                num.type = 'number';
                num.min = String(tune.min);
                num.max = String(tune.max);
                num.step = String(tune.step);
                num.value = String(tune.def);
                num.dataset.tuning = key;
                num.dataset.scope = 'setup';
                num.className = 'w-20 border rounded px-1 py-0.5 text-xs';
                num.setAttribute('aria-label', `${tune.label} value`);
                srow.appendChild(slider);
                srow.appendChild(num);
                trow.appendChild(srow);
                card.appendChild(trow);
            }
            box.addEventListener('change', () => { markSetupCustom(); syncSetupTuningEnabled(); });
            rc.appendChild(card);
        }
        rc.dataset.rendered = '1';
    }
    bindSetupTuning();
    renderSettingRows('setupSettingsRows', 'setup');
    bindSettingsSliders('setup', async () => { markSetupCustom(); });
    document.querySelectorAll('input[data-scope="setup"][data-setting]').forEach((el) => {
        if (!el.dataset.setupBound) {
            el.dataset.setupBound = '1';
            el.addEventListener('change', () => { syncSetupSliderToBox(el); markSetupCustom(); });
            el.addEventListener('input', () => { syncSetupSliderToBox(el); });
        }
    });
}

function syncSetupSliderToBox(boxEl) {
    const slider = document.querySelector(`input[data-scope="setup"][data-slider="${boxEl.dataset.setting}"]`);
    if (slider && boxEl.value !== '') slider.value = boxEl.value;
}

function applySetupScenario(key) {
    if (!SCENARIOS[key]) return;
    setupScenarioKey = key;
    const r = applyScenario(key);
    const radio = setupScenarioRadio(key);
    if (radio) radio.checked = true;
    document.querySelectorAll('input[data-setup-rule]').forEach((box) => {
        box.checked = !!r[box.dataset.setupRule];
    });
    syncSettingsInputs('setup', r);
    syncSetupTuning(r);
}

function markSetupCustom() {
    setupScenarioKey = 'custom';
    const radio = setupScenarioRadio('custom');
    if (radio) radio.checked = true;
}

function readSetupRules() {
    const flags = {};
    document.querySelectorAll('input[data-setup-rule]').forEach((box) => {
        flags[box.dataset.setupRule] = !!box.checked;
    });
    const tuned = readSettingsInputs('setup');
    const rules = { ...flags, econ: tuned.econ, harvest: tuned.harvest, doubles: tuned.doubles, tuning: readSetupTuning() };
    if (setupScenarioKey !== 'custom') rules.scenario = setupScenarioKey;
    return normalizeRules(rules);
}

let roomSetupMode = 'create'; // 'create' (Make Room) or 'edit' (host retunes live)
function setRoomSetupChrome() {
    const edit = roomSetupMode === 'edit';
    const title = document.getElementById('roomSetupTitle');
    const sub = document.getElementById('roomSetupSub');
    const confirm = document.getElementById('confirmRoomSetup');
    if (title) title.textContent = edit ? (isHost ? 'Room Settings' : 'Room Settings (read-only)') : 'Make Room — game setup';
    if (sub) sub.textContent = edit
        ? (isHost
            ? 'Saving applies to everyone in the room immediately — prices, interest, and payouts re-derive on every device.'
            : 'Only the host can change these — you are viewing the rules you play under.')
        : "Pick a scenario or mix your own rules and numbers, then make the room. The badge in the Market row always shows what's active.";
    if (confirm) {
        confirm.textContent = edit ? (isHost ? 'Save Settings' : 'Close') : 'Make Room';
    }
}
// Guest view: disable every input in the setup form so the modal is
// strictly read-only. Called with false on open/create to re-enable.
function setSetupFormReadonly(readonly) {
    const modal = document.getElementById('roomSetupModal');
    if (!modal) return;
    modal.querySelectorAll('input, select, textarea').forEach((el) => {
        el.disabled = !!readonly;
    });
    const tune = document.getElementById('confirmRoomSetup');
    if (tune) tune.disabled = false; // Close always works
}
function openRoomSetup() {
    roomSetupMode = 'create';
    renderSetupForm();
    applySetupScenario('standard');
    setRoomSetupChrome();
    setSetupFormReadonly(false);
    document.getElementById('roomSetupModal')?.classList.remove('hidden');
}
// Host mid-game retune: prefill the same form from the live room rules and
// save back to the room doc — the room-doc listener pushes them to guests.
async function openRoomSettings() {
    const status = document.getElementById('roomStatus');
    if (!currentRoomCode) {
        if (status) status.textContent = 'Join or create a room before editing its settings.';
        return;
    }
    try {
        await authReady;
        const snap = await getDoc(doc(db, 'rooms', currentRoomCode));
        const hostUid = snap.exists() ? (snap.data().hostUid || null) : null;
        currentRoomHostUid = hostUid;
        isHost = !!auth.currentUser?.uid && auth.currentUser.uid === hostUid;
        updateRoomUi();
    } catch (e) {
        console.error('Unable to verify room host before settings edit', e);
        if (status) status.textContent = roomErrorMessage(e);
        return;
    }
    if (!isHost) {
        if (status) status.textContent = 'Showing room settings (read-only — only the host can change them).';
    }
    roomSetupMode = 'edit';
    renderSetupForm();
    const r = normalizeRules(currentRoomRules);
    setupScenarioKey = (r.scenario && SCENARIOS[r.scenario]) ? r.scenario : 'custom';
    const radio = setupScenarioRadio(setupScenarioKey);
    if (radio) radio.checked = true;
    document.querySelectorAll('input[data-setup-rule]').forEach((box) => {
        box.checked = !!r[box.dataset.setupRule];
    });
    syncSettingsInputs('setup', r);
    syncSetupTuning(r);
    // Read-only for non-hosts: same modal, everything disabled, no save.
    // (Save is also re-checked server-side, so this is UX, not security.)
    setRoomSetupChrome();
    setSetupFormReadonly(!isHost);
    document.getElementById('roomSetupModal')?.classList.remove('hidden');
}
async function saveRoomSettings(rules) {
    const status = document.getElementById('roomStatus');
    if (status) status.textContent = 'Saving settings…';
    try {
        await authReady;
        const snap = await getDoc(doc(db, 'rooms', currentRoomCode));
        if (!snap.exists() || snap.data().hostUid !== auth.currentUser?.uid) {
            isHost = false;
            updateRoomUi();
            if (status) status.textContent = 'Settings were not saved: this account is no longer the room host.';
            return;
        }
        await setDoc(doc(db, 'rooms', currentRoomCode), {
            rules: normalizeRules(rules),
            last_activity_at: new Date().toISOString(),
        }, { merge: true });
        currentRoomRules = normalizeRules(rules);
        updateScenarioBadge();
        refreshPriceCells();
        updateTotals();
        try {
            if (fixedRollsOn()) liveRollValues = baseRollOrder();
            else if (!liveRollValues || !Object.keys(liveRollValues).length) {
                liveRollValues = {};
                for (const k of Object.keys(BASE_ROLL_VALUES)) liveRollValues[k] = shuffleRollsRandom(BASE_ROLL_VALUES[k]);
            }
        } catch {}
        populateRollTable();
        if (status) status.textContent = `Room ${currentRoomCode} settings saved — everyone follows`;
    } catch (e) {
        console.error(e);
        if (status) status.textContent = roomErrorMessage(e);
    }
}
function hideRoomSetup() {
    document.getElementById('roomSetupModal')?.classList.add('hidden');
    setSetupFormReadonly(false);
}

document.getElementById('cancelRoomSetup')?.addEventListener('click', hideRoomSetup);
document.getElementById('roomSetupModal')?.addEventListener('click', (e) => { if (e.target.id === 'roomSetupModal') hideRoomSetup(); });
document.getElementById('confirmRoomSetup')?.addEventListener('click', async () => {
    // Guest read-only view: Close dismisses, nothing saves.
    if (roomSetupMode === 'edit' && !isHost) { hideRoomSetup(); return; }
    const rules = readSetupRules();
    hideRoomSetup();
    if (roomSetupMode === 'edit') {
        if (currentRoomCode && isHost) await saveRoomSettings(rules);
        else if (document.getElementById('roomStatus')) document.getElementById('roomStatus').textContent = 'Settings were not saved: host status is no longer active.';
    } else {
        await finishMakeRoom(rules);
    }
});
document.getElementById('roomSettingsBtn')?.addEventListener('click', () => openRoomSettings());

document.getElementById('joinRoomBtn')?.addEventListener('click', async () => {
    const input = document.getElementById('roomCodeInput');
    const status = document.getElementById('roomStatus');
    const raw = (input?.value || '').toUpperCase().trim();
    if (!raw) { if (status) status.textContent = 'Enter a room code'; return; }
    if (status) status.textContent = 'Joining…';
    try {
        await joinRoom(raw);
        if (status) status.textContent = `Joined room ${raw}`;
    } catch (e) {
        console.error(e);
        if (status) status.textContent = roomErrorMessage(e);
    }
});

document.getElementById('leaveRoomBtn')?.addEventListener('click', async () => {
    await leaveRoom();
    document.getElementById('roomStatus').textContent = 'Left room — back to global leaderboard';
});

document.getElementById('roomQrBtn')?.addEventListener('click', async () => {
    roomQrVisible = !roomQrVisible;
    const wrap = document.getElementById('roomQrWrap');
    const btn = document.getElementById('roomQrBtn');
    if (!currentRoomCode) return;
    if (roomQrVisible) {
        await updateRoomQr(currentRoomCode);
        if (wrap) { wrap.classList.remove('hidden'); wrap.classList.add('flex'); }
        if (btn) btn.textContent = 'HIDE QR';
    } else {
        if (wrap) { wrap.classList.add('hidden'); wrap.classList.remove('flex'); }
        if (btn) btn.textContent = '📱 JOIN QR';
    }
});

document.getElementById('roomCodeInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('joinRoomBtn')?.click(); }
});
document.getElementById('roomCodeInput')?.addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0,4);
});

// boot room UI
initRoomFromUrl();

// Base price of an asset for trade-form defaults: the stable Cost-column
// base (dataset.base once priced, else the printed cell) — never the live
// market quote, never the old hardcoded 1000.
function assetBasePrice(asset) {
    const key = String(asset || '').toLowerCase();
    const costCell = document.querySelector(`.buy-btn[data-asset="${key}"]`)?.closest('tr')?.cells?.[3];
    const priceText = costCell?.querySelector('.cost-price')?.textContent ?? costCell?.textContent ?? '';
    const raw = (costCell?.dataset?.base ?? '').trim() !== '' ? costCell.dataset.base : priceText;
    const v = Math.round(parseFloat(String(raw).replace(/,/g, '')) || 0);
    return Math.max(0, v);
}
function resetTradePriceToBase(priceId, qtyId, asset) {
    const priceEl = document.getElementById(priceId);
    if (!priceEl) return;
    const qty = Math.max(1, parseInt(document.getElementById(qtyId)?.value || '1', 10) || 1);
    priceEl.value = String(assetBasePrice(asset) * qty);
}

// Single Trade entry point: one 🔄 Trade button opens the unified modal
// with Buy / Sell / Auction tabs. The three forms keep their own ids and
// handlers untouched — the tab functions only show the right panel. Old
// per-form show/hide fns are kept as thin wrappers in case anything else
// calls them.
function setTradeTab(which) {
    const tabs = [...document.querySelectorAll('#tradeModal [data-trade-tab]')];
    const panels = [...document.querySelectorAll('#tradeModal [data-trade-panel]')];
    const want = ['buy', 'sell', 'auction'].includes(which) ? which : 'buy';
    tabs.forEach((t) => {
        const on = t.dataset.tradeTab === want;
        t.setAttribute('aria-selected', String(on));
        t.className = on
            ? 'px-2 py-2 rounded-md text-sm font-bold text-white ' + (want === 'buy' ? 'bg-purple-600' : want === 'sell' ? 'bg-green-800' : 'bg-amber-500')
            : 'px-2 py-2 rounded-md text-sm font-bold text-gray-700 bg-gray-200';
    });
    panels.forEach((p) => p.classList.toggle('hidden', p.dataset.tradePanel !== want));
}
function showTradeModal(tab) {
    setTradeTab(tab);
    document.getElementById('tradeModal')?.classList.remove('hidden');
}
function hideTradeModal() {
    document.getElementById('tradeModal')?.classList.add('hidden');
}
document.getElementById('tradeBtn')?.addEventListener('click', () => showTradeModal('buy'));
document.querySelectorAll('#tradeModal [data-trade-tab]').forEach((t) => {
    t.addEventListener('click', () => {
        setTradeTab(t.dataset.tradeTab);
        if (t.dataset.tradeTab === 'buy') showCustomBuyModal();
        else if (t.dataset.tradeTab === 'sell') showCustomSellModal();
        else showAuctionModal();
    });
});
document.getElementById('cancelTrade')?.addEventListener('click', hideTradeModal);
document.getElementById('tradeModal')?.addEventListener('click', (e) => { if (e.target.id === 'tradeModal') hideTradeModal(); });

// custom buy wiring (tab + confirm/cancel inside the unified modal)
document.getElementById('cancelCustomBuy')?.addEventListener('click', hideTradeModal);
document.getElementById('confirmCustomBuy')?.addEventListener('click', performCustomBuy);
document.getElementById('customBuyAsset')?.addEventListener('change', () => { refreshCustomBuySellers(); resetTradePriceToBase('customBuyPrice', 'customBuyQty', document.getElementById('customBuyAsset')?.value || 'Hay'); updateCustomBuyPreview(); });
document.getElementById('customBuyQty')?.addEventListener('input', updateCustomBuyPreview);
document.getElementById('customBuyPrice')?.addEventListener('input', updateCustomBuyPreview);
document.getElementById('customBuySeller')?.addEventListener('change', updateCustomBuyPreview);

// custom sell wiring (mirror of buy: seller initiates, buyer accepts)
document.getElementById('cancelCustomSell')?.addEventListener('click', hideTradeModal);
document.getElementById('confirmCustomSell')?.addEventListener('click', performCustomSell);
document.getElementById('customSellAsset')?.addEventListener('change', () => { refreshCustomSellBuyers(); resetTradePriceToBase('customSellPrice', 'customSellQty', document.getElementById('customSellAsset')?.value || 'Hay'); updateCustomSellPreview(); });
document.getElementById('customSellQty')?.addEventListener('input', updateCustomSellPreview);
document.getElementById('customSellPrice')?.addEventListener('input', updateCustomSellPreview);
document.getElementById('customSellBuyer')?.addEventListener('change', updateCustomSellPreview);

// Auction wiring: seller lists property, room bids, creator closes.
document.getElementById('cancelAuction')?.addEventListener('click', hideTradeModal);
document.getElementById('confirmAuction')?.addEventListener('click', performAuction);
document.getElementById('auctionAsset')?.addEventListener('change', () => { resetTradePriceToBase('auctionPrice', 'auctionQty', document.getElementById('auctionAsset')?.value || 'Hay'); updateAuctionPreview(); });
document.getElementById('auctionQty')?.addEventListener('input', updateAuctionPreview);
document.getElementById('auctionPrice')?.addEventListener('input', updateAuctionPreview);

// Trade dropdowns populate on load; snapshots keep them fresh after.
try { refreshCustomBuySellers(); } catch {}
try { refreshCustomSellBuyers(); } catch {}

// host controls — only host sees Reset Room (imposterirl: host controls game start/settings)
document.getElementById('hostResetRoomBtn')?.addEventListener('click', async () => { await resetRoomForHost(); });
document.getElementById('hostResetGameBtn')?.addEventListener('click', async () => { await performReset({ keepRoom: true }); });
// guests can take over hosting so there is always a way to become host + make/run the game
document.getElementById('becomeHostBtn')?.addEventListener('click', async () => { await claimHost(); });

// Market readout (read-only): all settings are fixed at room creation.
// The badge names the scenario; the text lists the active rules for
// hand-mixed (Custom) rooms. Everyone sees the same via the room doc.
function updateScenarioBadge() {
    const badge = document.getElementById('scenarioBadge');
    const on = RULE_KEYS.filter((k) => !!currentRoomRules[k]);
    const names = on.map((k) => RULE_LABELS[k] || k);
    if (badge) {
        badge.textContent = scenarioName(currentRoomRules);
        badge.title = names.length ? `Active rules: ${names.join(', ')}` : 'Standard game — no market rules on';
    }
    const rulesText = document.getElementById('activeRulesText');
    if (rulesText) rulesText.textContent = names.join(' • ');
}

// Number settings (economy + harvest tuning): slider + number-box rows
// rendered from one spec for the room setup screen (scope 'setup').
// Setup rows are shared by room creation and host mid-game settings edits.
const SETTING_SPECS = [
    { group: 'econ', key: 'debtCap', label: 'Max loan $', min: 0, max: 500000, step: 5000, def: 50000, desc: 'The biggest loan the bank will give you. Set to 0 for no loans at all (Debt-Free).' },
    { group: 'econ', key: 'interestPct', label: 'Interest %', min: 0, max: 100, step: 1, def: 10, desc: 'Yearly cut added to what you owe. Higher means borrowed money costs more over time.' },
    { group: 'econ', key: 'downPct', label: 'Min down %', min: 20, max: 100, step: 5, def: 20, desc: 'Cash you must pay up front on every buy — the rest is borrowed. Always at least 20%, even if set lower. 100 means cash only.' },
    { group: 'harvest', key: 'hayMidQty', label: 'Hay mid qty', min: 2, max: 20, step: 1, def: 5, desc: 'Hay you must own to reach the middle bonus tier on roll payouts.' },
    { group: 'harvest', key: 'hayMidMult', label: 'Hay mid ×', min: 1, max: 3, step: 0.5, def: 1.5, desc: 'Hay roll payout multiplier once you reach the middle tier.' },
    { group: 'harvest', key: 'hayHighQty', label: 'Hay high qty', min: 3, max: 30, step: 1, def: 10, desc: 'Hay you must own to reach the top bonus tier on roll payouts.' },
    { group: 'harvest', key: 'hayHighMult', label: 'Hay high ×', min: 1, max: 5, step: 0.5, def: 2, desc: 'Hay roll payout multiplier once you reach the top tier.' },
    { group: 'harvest', key: 'equipRate', label: 'Equip +%/unit', min: 0, max: 200, step: 5, def: 20, percent: true, desc: 'Extra crop on every roll for each tractor (hay) or harvester (grain) you own.' },
    { group: 'harvest', key: 'equipCap', label: 'Equip cap', min: 0, max: 10, step: 1, def: 5, desc: 'Most tractors/harvesters that count toward the bonus. The rest still count for net worth.' },
    { group: 'doubles', key: 'min', label: 'Doubles at $', min: 0, max: 2000000, step: 25000, def: 250000, desc: 'Net worth any one player must reach before the room may buy in bulk. 0 = always on.' },
    { group: 'doubles', key: 'mult', label: 'Doubles ×', min: 1, max: 10, step: 1, def: 2, desc: 'How many units one purchase covers once unlocked. Set 1 to switch bulk doubles off entirely.' }
];
const HOST_SETTING_FIELDS = [
    ['econ', 'debtCap'], ['econ', 'interestPct'], ['econ', 'downPct'],
    ['harvest', 'hayMidQty'], ['harvest', 'hayMidMult'],
    ['harvest', 'hayHighQty'], ['harvest', 'hayHighMult'],
    ['harvest', 'equipRate'], ['harvest', 'equipCap'],
    ['doubles', 'min'], ['doubles', 'mult']
];

// Tap-to-reveal explainer: the ⓘ button toggles its tip without
// triggering the surrounding label/row (mobile has no hover).
function wireInfoButton(btn, tip) {
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        tip.classList.toggle('hidden');
    });
}

function makeInfoButton(about) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'info-btn';
    btn.textContent = 'i';
    btn.setAttribute('aria-label', `What does this do? ${about}`);
    return btn;
}

function renderSettingRows(containerId, scope) {
    const box = document.getElementById(containerId);
    if (!box || box.dataset.rendered === '1') return;
    box.innerHTML = '';
    let lastGroup = '';
    let grid = null;
    for (const spec of SETTING_SPECS) {
        if (spec.group !== lastGroup) {
            lastGroup = spec.group;
            const h = document.createElement('h5');
            h.className = 'mt-2 font-semibold text-gray-500';
            h.textContent = spec.group === 'econ' ? 'ECONOMY (needs Economy ☑)'
                : spec.group === 'harvest' ? 'HARVEST (needs Harvest ☑)'
                : 'BULK DOUBLES (×1 turns them off)';
            box.appendChild(h);
            grid = document.createElement('div');
            grid.className = 'mt-1 grid grid-cols-1 gap-2';
            box.appendChild(grid);
        }
        const label = document.createElement('label');
        label.className = 'flex flex-col gap-1';
        const head = document.createElement('span');
        head.className = 'flex items-center gap-1 text-sm font-medium text-gray-700';
        const nameEl = document.createElement('span');
        nameEl.textContent = spec.label;
        const info = makeInfoButton(spec.label);
        const tip = document.createElement('span');
        tip.className = 'info-tip hidden text-xs';
        tip.textContent = spec.desc;
        wireInfoButton(info, tip);
        head.appendChild(nameEl);
        head.appendChild(info);
        label.appendChild(head);
        label.appendChild(tip);
        const row = document.createElement('span');
        row.className = 'flex items-center gap-2';
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = String(spec.min);
        slider.max = String(spec.max);
        slider.step = String(spec.step);
        slider.value = String(spec.def);
        slider.dataset.slider = `${spec.group}.${spec.key}`;
        slider.dataset.scope = scope;
        slider.className = 'flex-1';
        slider.setAttribute('aria-label', spec.label);
        const num = document.createElement('input');
        num.type = 'number';
        num.min = String(spec.min);
        num.max = String(spec.max);
        num.step = String(spec.step);
        num.value = String(spec.def);
        num.dataset.setting = `${spec.group}.${spec.key}`;
        num.dataset.scope = scope;
        num.className = 'w-20 border rounded px-1 py-0.5 text-xs';
        num.setAttribute('aria-label', `${spec.label} value`);
        row.appendChild(slider);
        row.appendChild(num);
        label.appendChild(row);
        grid.appendChild(label);
    }
    box.dataset.rendered = '1';
}

function settingInput(scope, group, key) {
    return document.querySelector(`input[data-scope="${scope}"][data-setting="${group}.${key}"]`);
}
function settingSlider(scope, group, key) {
    return document.querySelector(`input[data-scope="${scope}"][data-slider="${group}.${key}"]`);
}
// Equipment rate stores a fraction (0.2) but shows as a friendly percent (20).
function shownSettingValue(group, key, stored) {
    return (group === 'harvest' && key === 'equipRate') ? Math.round(stored * 100) : stored;
}
function storedSettingValue(group, key, shown) {
    return (group === 'harvest' && key === 'equipRate') ? shown / 100 : shown;
}

function syncSettingsInputs(scope, rules = currentRoomRules) {
    // Show the stored draft (clamped). Host groups grey out while their
    // checkbox is off — unticked groups play standard values. The setup
    // draft always edits live (its checkboxes gate on confirm).
    const econ = normalizeEcon(rules.econ);
    const harvest = normalizeHarvest(rules.harvest);
    const doubles = activeDoubles(rules);
    const groups = { econ, harvest, doubles };
    const enabled = scope === 'setup'
        ? { econ: true, harvest: true, doubles: true }
        : { econ: !!rules.customecon, harvest: !!rules.customharvest, doubles: true };
    for (const [group, key] of HOST_SETTING_FIELDS) {
        const shown = shownSettingValue(group, key, groups[group][key]);
        const num = settingInput(scope, group, key);
        if (num) { num.value = shown; num.disabled = !enabled[group]; }
        const slider = settingSlider(scope, group, key);
        if (slider) { slider.value = shown; slider.disabled = !enabled[group]; }
    }
}

function readSettingsInputs(scope) {
    const out = { econ: {}, harvest: {}, doubles: {} };
    for (const [group, key] of HOST_SETTING_FIELDS) {
        const el = settingInput(scope, group, key);
        if (!el) continue;
        // Cleared input means 0 (typed 0 works too); normalizeRules clamps
        // each field into its valid range from there.
        const n = el.value === '' ? 0 : Number(el.value);
        out[group][key] = storedSettingValue(group, key, n);
    }
    return out;
}

// Slider drags preview in the box live; the room-doc save fires on release
// (change), same as typing a number and leaving the box.
function bindSettingsSliders(scope, onCommit) {
    document.querySelectorAll(`input[data-scope="${scope}"][data-slider]`).forEach((slider) => {
        if (slider.dataset.sliderBound) return;
        slider.dataset.sliderBound = '1';
        const pair = document.querySelector(`input[data-scope="${scope}"][data-setting="${slider.dataset.slider}"]`);
        slider.addEventListener('input', () => { if (pair) pair.value = slider.value; });
        slider.addEventListener('change', async () => {
            if (pair) pair.value = slider.value;
            await onCommit();
        });
    });
}

// Number settings live only in the room setup screen (scope 'setup') —
// there is no mid-game tuning. The shared renderer above serves it.

// --- Digital dice — hidden by default, for tables without physical dice ---
// Classic per-unit roll payouts, ascending: roll 1 pays worst, roll 6 best.
// The same six numbers per crop; every collected payout deals them into a
// fresh random order (see reshuffleRollTables), so the best payout can land
// on any roll 1-6 each time.
const BASE_ROLL_VALUES = {
  Hay: [400, 600, 1000, 1500, 2200, 3000],
  Grain: [800, 1500, 2500, 3800, 5300, 7000],
  Fruit: [2000, 3500, 6000, 9000, 13000, 17500],
  Cows: [1400, 2000, 2800, 3800, 5000, 7500]
};
// Live per-crop order. Shuffled from the moment the game loads and
// re-dealt after every collected payout — a fresh random permutation of
// the same six values, so any roll 1-6 can pay best or worst at any point.
// Fixed mode (room rule Fixed rolls ON): classic ascending order always,
// never re-dealt. Qty edits and dice rolls repaint via populateRollTable()
// but never reshuffle on their own.
function fixedRollsOn() {
    try { return !!(normalizeRules(currentRoomRules).shufflerolls && currentRoomCode); }
    catch { return false; }
}
function baseRollOrder() {
    const out = {};
    for (const k of Object.keys(BASE_ROLL_VALUES)) out[k] = [...BASE_ROLL_VALUES[k]];
    return out;
}
let liveRollValues = {};
for (const k of Object.keys(BASE_ROLL_VALUES)) {
    liveRollValues[k] = shuffleRollsRandom(BASE_ROLL_VALUES[k]);
}
// After a payout the table re-deals with every value masked. Flash the whole
// table for a second first, so players see what the new deal looks like
// before it goes dark again.
function flashRollTable(ms = 1000) {
    const buttons = [...document.querySelectorAll('.roll-table button.roll-cell-button')];
    if (!buttons.length) return;
    buttons.forEach(revealRollAmount);
    // Label the reveal: these numbers are the NEXT deal, not the payout that
    // was just collected (that confusion made the table look "wrong").
    try {
        const banner = document.getElementById('rollDealBanner');
        if (banner) banner.classList.remove('hidden');
        document.querySelector('.roll-table')?.classList.add('is-preview');
    } catch {}
    clearTimeout(flashRollTable._t);
    flashRollTable._t = setTimeout(() => {
        maskAllRollAmounts();
        try {
            document.getElementById('rollDealBanner')?.classList.add('hidden');
            document.querySelector('.roll-table')?.classList.remove('is-preview');
        } catch {}
        // A roll can be marked while the flash is running — keep its column
        // visible instead of hiding the number they're about to collect.
        const n = parseInt(document.querySelector('.roll-table')?.dataset.lastRoll || '', 10);
        if (n >= 1 && n <= 6) revealRollColumn(n);
    }, ms);
}
function maskAllRollAmounts() {
    document.querySelectorAll('.roll-table button.roll-cell-button').forEach((b) => {
        if (b.dataset.amount) hideRollAmount(b, b.dataset.amount);
    });
}
// Selecting a roll shows exactly what that roll pays right now: every crop's
// cell in that column unmasks (the rest stay hidden), so the player sees
// what they could collect without the whole table being public.
function revealRollColumn(n) {
    const table = document.querySelector('.roll-table');
    if (!table) return;
    const col = parseInt(n, 10);
    maskAllRollAmounts();
    if (!(col >= 1 && col <= 6)) return;
    table.querySelectorAll('tr').forEach((row) => {
        const cell = row.cells[col];
        if (cell) cell.querySelectorAll('button.roll-cell-button').forEach(revealRollAmount);
    });
}
// A deal is live until a payout is taken from it. After that the table keeps
// showing the SAME numbers (the ones you collected from) and only re-deals
// when you mark your next roll — so anything on screen is always collectable.
// Fixed mode: no re-deal ever, the classic order stands.
function reshuffleRollTables() {
    if (fixedRollsOn()) {
        clearRollColumn();
        try { populateRollTable(); } catch {}
        return;
    }
    liveRollValues = {};
    for (const k of Object.keys(BASE_ROLL_VALUES)) {
        liveRollValues[k] = shuffleRollsRandom(BASE_ROLL_VALUES[k]);
    }
    clearRollColumn();
    try { populateRollTable(); } catch {}
    // One quick pulse so the post-tap reorder reads as intentional.
    try {
        const table = document.querySelector('.roll-table');
        if (table) {
            table.classList.remove('reshuffled');
            void table.offsetWidth;
            table.classList.add('reshuffled');
        }
    } catch {}
}
// Active-roll linkage: every ledger entry stamped with `r` belongs to the
// same event as the roll-table column the roll marked. The table paints the
// column; rows carrying this roll number get the matching wash + note dot.
let activeLinkedRoll = null;
function extractRollTag(note) {
    const m = String(note || '').match(/roll\s+(\d+)/i);
    const n = m ? parseInt(m[1], 10) : NaN;
    return (n >= 1 && n <= 6) ? n : null;
}
function setLinkedRoll(n) {
    activeLinkedRoll = (n >= 1 && n <= 6) ? n : null;
    try { paintRollColumnLinked(); renderLinkedLedger(); } catch {}
}
function clearLinkedRoll() {
    activeLinkedRoll = null;
    try { paintRollColumnLinked(); renderLinkedLedger(); } catch {}
}
function paintRollColumnLinked() {
    const linked = document.querySelectorAll('.roll-table .is-linked');
    linked.forEach((c) => c.classList.remove('is-linked'));
    if (activeLinkedRoll == null) return;
    const table = document.querySelector('.roll-table');
    if (!table) return;
    table.querySelectorAll('tr').forEach((row) => {
        const cell = row.cells[activeLinkedRoll];
        if (!cell) return;
        if (cell.tagName === 'TH') cell.classList.add('is-linked');
        else cell.querySelectorAll('button.roll-cell-button').forEach((b) => b.classList.add('is-linked'));
    });
}
function entryRollTag(entry) {
    return extractRollTag(txNote(entry));
}
function renderLinkedLedger() {
    const table = document.getElementById('financialTable');
    if (!table) return;
    table.querySelectorAll('tr[data-linked-roll]').forEach((r) => r.removeAttribute('data-linked-roll'));
    if (activeLinkedRoll == null) return;
    const tagged = (entry) => entryRollTag(entry) === activeLinkedRoll;
    const cashIdx = (data.transactions?.cash || []).map((e, i) => tagged(e) ? i : -1).filter((i) => i >= 0);
    const loanIdx = (data.transactions?.loan || []).map((e, i) => tagged(e) ? i : -1).filter((i) => i >= 0);
    if (cashIdx.length === 0 && loanIdx.length === 0) return;
    // Rows are newest-first, same order as the ledger lists.
    const rows = [...table.querySelectorAll('tr')].filter((r) => r.querySelector('.cash-transaction') || r.querySelector('.loan-transaction'));
    let hit = 0;
    rows.forEach((row) => {
        const cashCell = row.querySelector('.cash-transaction');
        const loanCell = row.querySelector('.loan-transaction');
        const cashPos = cashCell ? [...table.querySelectorAll('.cash-transaction')].indexOf(cashCell) : -1;
        const loanPos = loanCell ? [...table.querySelectorAll('.loan-transaction')].indexOf(loanCell) : -1;
        if ((cashPos >= 0 && cashIdx.includes(cashPos)) || (loanPos >= 0 && loanIdx.includes(loanPos))) {
            row.setAttribute('data-linked-roll', String(activeLinkedRoll));
            hit++;
        }
    });
    return hit;
}
// Highlight the table column matching the rolled number so players can
// find the payout to tap. Cleared whenever the tables reshuffle.
function paintRollColumn() {
    const table = document.querySelector('.roll-table');
    if (!table) return;
    const n = parseInt(table.dataset.lastRoll || '', 10);
    table.querySelectorAll('.is-roll-col').forEach((c) => c.classList.remove('is-roll-col'));
    if (!(n >= 1 && n <= 6)) return;
    table.querySelectorAll('tr').forEach((row) => {
        const cell = row.cells[n];
        if (cell) cell.classList.add('is-roll-col');
    });
}
// Record the rolled number: the digital dice settles here, and real-dice
// players roll physically then tap the payout directly. Same-face taps
// re-record: one roll = one log entry, and undo removes exactly one entry
// (see undoLastAction), so log length always matches dice taps 1:1.
// rankOverride lets the payout collector attach the deal-relative standing
// computed from the tapped cell (same-tick, no re-read of the DOM).
function setRollColumn(n, rankOverride) {
    const table = document.querySelector('.roll-table');
    if (!table) return;
    n = parseInt(n, 10);
    if (!(n >= 1 && n <= 6)) return;
    table.dataset.lastRoll = String(n);
    // Marking a face is how real-dice tables record their roll.
    if (typeof recordRoll === 'function') { try { recordRoll(n, rankOverride); } catch {} }
    paintRollColumn();
    try { revealRollColumn(n); } catch {}
}
function clearRollColumn() {
    const table = document.querySelector('.roll-table');
    if (!table) return;
    delete table.dataset.lastRoll;
    table.querySelectorAll('.is-roll-col').forEach((c) => c.classList.remove('is-roll-col'));
}
let diceHistory = [];
let diceRolling = false;
function setDiceDisplay(value) {
    const el = document.getElementById('diceDisplay');
    if (el) el.textContent = String(value);
}
function pushDiceHistory(text) {
    diceHistory.unshift(text);
    if (diceHistory.length > 20) diceHistory = diceHistory.slice(0, 20);
    const h = document.getElementById('diceHistory');
    if (h) {
        // Label the strip so the rolled values read as history, not noise.
        h.textContent = diceHistory.length ? `Recent rolls: ${diceHistory.join(' · ')}` : '';
    }
}
// --- Roll log: every roll (digital or marked from real dice) is recorded so
// the charts can show what came up, when, and how the distribution looked.
// The log is undoable 1:1 — each entry tags its roll with a unique id, and
// the payout collection tags the undo entry with the same id, so Undo of
// a roll's payout pops exactly that roll's dot. Unmatched dots (rolled but
// never collected, or collected before this build) are left alone.
let rollSeq = 0;
let rollLog = []; // [{t, v, id, rank?}] — rank is 0..1 relative standing
let lastRollId = null;                 // within the dealt table (null in fixed mode)
let recordRollPendingRank = null; // set by the payout collector same-tick
function recordRoll(v, rankOverride) {
    const n = Math.floor(Number(v));
    if (!(n >= 1 && n <= 6)) return;
    rollSeq += 1;
    lastRollId = rollSeq;
    // Monotonic timestamps: Date.now() can repeat within the same ms on
    // fast taps, which folded distinct rolls onto one chart x. Bump past
    // the last entry instead (same pattern as recordHistoryPoint).
    let now = Date.now();
    const last = rollLog[rollLog.length - 1];
    if (last && now <= last.t) now = last.t + 1;
    const entry = { t: now, v: n, id: rollSeq };
    const rk = Number(recordRollPendingRank ?? rankOverride);
    recordRollPendingRank = null;
    if (Number.isFinite(rk)) entry.rank = Math.min(1, Math.max(0, rk));
    rollLog.push(entry);
    if (rollLog.length > 500) rollLog = rollLog.slice(-500);
    try { if (typeof data === 'object' && data) data.rolls = rollLog; } catch {}
    // Save right away so a rolled-but-not-yet-collected roll survives reload.
    try { saveQuantitiesToLocalStorage(); } catch {}
    try { refreshRollCharts(); } catch {}
}
function ensureRollLogIds() {
    let changed = false;
    let top = Number(rollSeq) || 0;
    for (const r of rollLog) {
        const id = Number(r?.id);
        if (Number.isFinite(id) && id > top) top = id;
    }
    const seen = new Set();
    const clean = [];
    for (const r of rollLog) {
        if (!r || typeof r !== 'object' || !(Number(r.v) >= 1 && Number(r.v) <= 6)) {
            changed = true;
            continue;
        }
        let id = Number(r.id);
        if (!(Number.isFinite(id) && id > 0) || seen.has(id)) {
            top += 1;
            id = top;
            r.id = id;
            changed = true;
        } else if (r.id !== id) {
            r.id = id;
            changed = true;
        }
        seen.add(id);
        clean.push(r);
    }
    if (clean.length !== rollLog.length) rollLog = clean;
    rollSeq = Math.max(Number(rollSeq) || 0, top);
    if (changed && typeof data === 'object' && data) data.rolls = rollLog;
    return changed;
}
function parseLedgerRollEntry(entry) {
    const note = txNote(entry).trim();
    if (!note) return null;
    // Payout notes are exactly "Hay roll 5" / "Grain roll 3" etc. Expense
    // notes mention a roll too but start with "Operating expense" and must
    // never count as a roll log entry.
    const m = note.match(/^(Hay|Grain|Fruit|Corn|Cows)\s+roll\s+([1-6])\b/i);
    if (!m) return null;
    return { asset: m[1].toLowerCase(), v: Number(m[2]) };
}
// Backfill missing roll log entries from the cash ledger. Ledger notes are
// the durable record (they already survived old clients that didn't write
// roll_log); rollLog is the per-face series the charts consume. Add only
// faces the ledger has more of than rollLog, so live logging never doubles.
function syncRollLogFromLedger() {
    try {
        ensureRollLogIds();
        const ledger = Array.isArray(data?.transactions?.cash) ? data.transactions.cash : [];
        if (!ledger.length) return false;
        const ledgerRolls = [];
        for (let i = ledger.length - 1; i >= 0; i--) {
            const parsed = parseLedgerRollEntry(ledger[i]);
            if (parsed) ledgerRolls.push(parsed);
        }
        if (!ledgerRolls.length) return false;
        const haveByFace = {};
        let topId = Number(rollSeq) || 0;
        for (const r of rollLog) {
            const v = Number(r?.v);
            if (v >= 1 && v <= 6) haveByFace[v] = (haveByFace[v] || 0) + 1;
            const id = Number(r?.id);
            if (Number.isFinite(id) && id > topId) topId = id;
        }
        const ledgerByFace = {};
        for (const r of ledgerRolls) ledgerByFace[r.v] = (ledgerByFace[r.v] || 0) + 1;
        const deficit = {};
        let missingTotal = 0;
        for (let v = 1; v <= 6; v++) {
            const d = (ledgerByFace[v] || 0) - (haveByFace[v] || 0);
            if (d > 0) { deficit[v] = d; missingTotal += d; }
        }
        if (!missingTotal) return false;
        const missingFaces = [];
        for (const r of ledgerRolls) {
            if ((deficit[r.v] || 0) > 0) { missingFaces.push(r.v); deficit[r.v] -= 1; }
        }
        // Place backfilled rolls before any existing logged roll, spread over
        // the game's elapsed time so the roll chart shows a sensible timeline.
        const existingTimes = rollLog.map((r) => Number(r?.t)).filter(Number.isFinite);
        const now = Date.now();
        const gameStart = Number(data?.game?.createdAt) || 0;
        const end = existingTimes.length ? Math.min(...existingTimes) - 1 : now;
        let start = (gameStart > 0 && gameStart < end) ? gameStart : end - missingFaces.length * 60000;
        const minSpan = missingFaces.length * 1000;
        if (end - start < minSpan) start = end - minSpan;
        const span = Math.max(0, end - start);
        const added = missingFaces.map((v, i) => {
            topId += 1;
            const t = Math.round(start + ((i + 1) * span) / (missingFaces.length + 1));
            return { t, v, id: topId };
        });
        rollLog = rollLog.concat(added).sort((a, b) => Number(a?.t) - Number(b?.t));
        if (rollLog.length > 500) rollLog = rollLog.slice(-500);
        rollSeq = topId;
        if (typeof data === 'object' && data) data.rolls = rollLog;
        return true;
    } catch { return false; }
}
// Import roll entries synced from another device without duplicating ids.
function adoptRemoteRollLog(remoteRolls) {
    if (!Array.isArray(remoteRolls) || !remoteRolls.length) return false;
    ensureRollLogIds();
    let changed = false;
    let top = Number(rollSeq) || 0;
    for (const r of rollLog) top = Math.max(top, Number(r?.id) || 0);
    const haveIds = new Set(rollLog.map((r) => Number(r?.id)).filter(Number.isFinite));
    for (const r of remoteRolls) {
        const v = Number(r?.v);
        if (!(v >= 1 && v <= 6)) continue;
        const idNum = Number(r?.id);
        if (Number.isFinite(idNum) && haveIds.has(idNum)) continue;
        if (!Number.isFinite(idNum)) {
            const same = rollLog.some((x) => Number(x?.t) === Number(r?.t) && Number(x?.v) === v);
            if (same) continue;
        }
        const t = Number.isFinite(Number(r?.t)) ? Number(r.t) : Date.now();
        const entry = { ...r, t, v };
        if (Number.isFinite(idNum)) { entry.id = idNum; haveIds.add(idNum); top = Math.max(top, idNum); }
        else { top += 1; entry.id = top; }
        rollLog.push(entry);
        changed = true;
    }
    if (changed) {
        rollLog.sort((a, b) => Number(a?.t) - Number(b?.t));
        rollLog = rollLog.slice(-500);
        rollSeq = Math.max(top, Number(rollSeq) || 0);
        if (typeof data === 'object' && data) data.rolls = rollLog;
    }
    ensureRollLogIds();
    return changed;
}
function rollDice() {
    if (diceRolling) return null;
    const roll = Math.floor(Math.random() * 6) + 1; // 1-6 only
    // Logging happens in setRollColumn (the settle path), so a digital roll and
    // a hand-marked roll can never be counted twice.
    const el = document.getElementById('diceDisplay');
    if (!el) { pushDiceHistory(String(roll)); return roll; }
    // Tumble through faces before settling, so rolling the same number
    // twice in a row still reads as a fresh roll. Settling lights up the
    // matching table column so the payout is easy to find and tap.
    diceRolling = true;
    const btn = document.getElementById('rollDiceBtn');
    if (btn) btn.disabled = true;
    let i = 0;
    const iv = setInterval(() => {
        i++;
        if (i >= 6) {
            clearInterval(iv);
            setDiceDisplay(`🎲 ${roll}`);
            pushDiceHistory(String(roll));
            try {
                // Rank the roll within the CURRENT deal before
                // setRollColumn logs it: best face => 1, worst => 0.
                // Deal-relative, so it stays comparable across shuffles.
                let dealRank = null;
                try {
                    const table = document.querySelector('.roll-table');
                    const cells = table ? [...table.querySelectorAll('tr')].map(r => r.cells[roll]) : [];
                    const vals = cells.map(c => parseFloat(String(c?.querySelector('button.roll-cell-button')?.dataset.amount || '').replace(/,/g, ''))).filter(Number.isFinite);
                    const uniq = [...new Set(vals)].sort((a, b) => a - b);
                    const myVal = vals[0];
                    if (uniq.length > 1 && Number.isFinite(myVal)) dealRank = uniq.indexOf(myVal) / (uniq.length - 1);
                    else if (uniq.length === 1) dealRank = 0.5;
                } catch { dealRank = null; }
                recordRollPendingRank = dealRank;
                setRollColumn(roll);
            } catch {}
            try { navigator.vibrate && navigator.vibrate(10); } catch {}
            diceRolling = false;
            if (btn) btn.disabled = false;
        } else {
            setDiceDisplay(`🎲 ${Math.floor(Math.random() * 6) + 1}`);
        }
    }, 60);
    return roll;
}
function setDiceVisible(visible) {
    const comp = document.getElementById('diceComponent');
    const toggle = document.getElementById('toggleDiceBtn');
    if (comp) comp.classList.toggle('hidden', !visible);
    if (toggle) toggle.classList.toggle('hidden', visible);
    undoToast(visible ? 'Dice shown — tap Roll 1-6' : 'Dice hidden');
}
document.getElementById('toggleDiceBtn')?.addEventListener('click', () => setDiceVisible(true));
document.getElementById('hideDiceBtn')?.addEventListener('click', () => setDiceVisible(false));
document.getElementById('rollDiceBtn')?.addEventListener('click', () => rollDice());
// Phones open on the Rolls screen with the dice buried behind an extra tap,
// so show it by default on small screens (Hide still works afterwards).
try {
    if (window.matchMedia?.('(max-width: 600px)').matches) setDiceVisible(true);
} catch {}
// Tap feedback for EVERY button: a dip + ripple at the tap point + a short
// click-pop, so desktop clicks and phone taps both feel answered. Light
// buttons ripple white, dark-on-light pills ripple dark (per-button class).
// Sound + haptics honor the Menu toggles (persisted, default ON): silent
// mode skips both without touching the visual ripple.
function feedbackEnabled(kind) {
    try {
        if (kind === 'sound') return localStorage.getItem('fgSound') !== 'off';
        if (kind === 'haptics') return localStorage.getItem('fgHaptics') !== 'off';
    } catch {}
    return true;
}
document.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest?.('button');
    if (!btn || btn.disabled) return;
    btn.classList.add('is-pressed');
    clearTimeout(btn._pressT);
    btn._pressT = setTimeout(() => btn.classList.remove('is-pressed'), 180);
    try {
        const r = btn.getBoundingClientRect();
        const ripple = document.createElement('span');
        ripple.className = 'tap-ripple';
        const size = Math.max(r.width, r.height) * 2.2;
        ripple.style.width = ripple.style.height = `${size}px`;
        ripple.style.left = `${(e.clientX || r.left + r.width / 2) - r.left}px`;
        ripple.style.top = `${(e.clientY || r.top + r.height / 2) - r.top}px`;
        btn.appendChild(ripple);
        setTimeout(() => ripple.remove(), 360);
    } catch {}
    if (feedbackEnabled('haptics')) { try { navigator.vibrate && navigator.vibrate(10); } catch {} }
    if (feedbackEnabled('sound')) {
    try {
        const pop = btn._tapPop || (btn._tapPop = new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA='));
        pop.currentTime = 0;
        pop.volume = 0.04;
        pop.play().catch(() => {});
    } catch {}
    }
}, { passive: true });

// --- Custom Buy — buy property from another player at custom price ---
// Open-offer choice shared by both trade modals: anyone sharing this trade
// room may accept, first come first served. The inbox is room-scoped, so
// "anyone" always means the room the offer is posted in (or the lobby).
function addOpenOfferOption(sel) {
    const openOpt = document.createElement('option');
    openOpt.value = 'OPEN';
    openOpt.textContent = currentRoomCode ? `Anyone in room ${currentRoomCode} (open offer)` : 'Anyone online (open offer)';
    sel.appendChild(openOpt);
}
function isOpenOfferValue(sel) {
    return sel && sel.value === 'OPEN';
}
// Counterparties for a given asset: everyone else in the trade room who
// actually holds it (besides the bank/open options already listed).
function counterpartiesHolding(asset) {
    const mine = (document.getElementById('editableUsername')?.innerText.trim() || '');
    const inScope = (latestLeaderboardData || []).filter((p) =>
        (p.username || '').trim() && (p.username || '').trim() !== mine && p.username !== 'Enter name'
        && (!currentRoomCode || (p.roomCode || '').toUpperCase() === currentRoomCode.toUpperCase()));
    return inScope.filter((p) => getSellerQty(p, asset) > 0);
}
function refreshCustomBuySellers() {
    const sel = document.getElementById('customBuySeller');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';
    const others = counterpartiesHolding(document.getElementById('customBuyAsset')?.value || 'Hay');
    addOpenOfferOption(sel);
    if (others.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = currentRoomCode ? 'No other players in this room yet' : 'No other players online yet';
        sel.appendChild(opt);
    } else {
        others.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p._id || p.username;
            // store uid in dataset for Firestore update, display name + qty preview
            opt.dataset.uid = p._id || '';
            opt.dataset.username = p.username;
            const assetName = document.getElementById('customBuyAsset')?.value || 'Hay';
            const qty = getSellerQty(p, assetName);
            opt.textContent = `${p.username} — ${assetName}: ${qty} (net $${(p.networth||0).toLocaleString()})`;
            sel.appendChild(opt);
        });
    }
    // Default to a named counterparty when one exists (preserves the old
    // pre-select behavior); otherwise fall back to the placeholder so an
    // open offer never posts by accident from a stale default.
    const wantBuy = prev && [...sel.options].some(o => o.value === prev) ? prev
        : ([...sel.options].find(o => o.value && o.value !== 'OPEN' && o.value !== 'BANK')?.value
            ?? ([...sel.options].some(o => o.value === '') ? '' : sel.options[0]?.value));
    if (wantBuy !== undefined) sel.value = wantBuy;
    updateCustomBuyPreview();
}
// Every asset the Buy buttons sell is tradeable: options/buyable cards are
// property, not just crops. Built from the live spreadsheet so a new row
// is tradeable the moment it gets a Buy button.
function tradeableAssets() {
    const names = [...document.querySelectorAll('.buy-btn[data-asset]')]
        .map((b) => String(b.getAttribute('data-asset') || ''))
        .filter(Boolean);
    return [...new Set(names)].map((a) => a.charAt(0).toUpperCase() + a.slice(1));
}
function fillAssetSelect(selId) {
    const sel = document.getElementById(selId);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';
    for (const name of tradeableAssets()) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name === 'Farm' ? 'Farm Cows' : name === 'Cows' ? 'Ranch Cows' : name;
        sel.appendChild(opt);
    }
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
}
function getAssetQtyKey(asset) {
    const map = { Hay: 'Hay', Grain: 'Grain', Fruit: 'Fruit', Farm: 'Farm', Cows: 'Cows', Harvester: 'Harvester', Tractor: 'Tractor' };
    return map[asset] || asset;
}
function getSellerQty(sellerData, asset) {
    if (!sellerData) return 0;
    const key = asset.toLowerCase();
    if (key === 'cows' || key === 'ranch cows') {
        // Prefer the split ranch field; fall back to combined cows for legacy docs
        if (sellerData.ranch != null) return Number(sellerData.ranch || 0);
        if (sellerData.farm != null) return Number(sellerData.cows || 0) - Number(sellerData.farm || 0);
        return Number(sellerData.cows || 0);
    }
    if (key === 'farm' || key === 'farm cows') {
        if (sellerData.farm != null) return Number(sellerData.farm || 0);
        return Number(sellerData.cows || 0); // legacy docs only stored combined cows
    }
    if (key === 'harvester') return Number(sellerData.harvester || 0);
    if (key === 'tractor') return Number(sellerData.tractor || 0);
    return Number(sellerData[key] ?? sellerData[key.toLowerCase()] ?? 0);
}
// My own board holdings (DOM-grained) — used to validate sell offers and accepts.
function myAssetQty(asset) {
    const classMap = { Hay:'qty-hay', Grain:'qty-grain', Fruit:'qty-fruit', Farm:'qty-farm', Cows:'qty-cows', Harvester:'qty-harvester', Tractor:'qty-tractor' };
    const cell = document.querySelector(`.${classMap[getAssetQtyKey(asset)] || 'qty-hay'}`);
    return parseInt(cell?.textContent || '0', 10) || 0;
}
// Who may click Accept: a party who didn't create the offer. Offers predate
// createdBy were buyer-created (Custom Buy), so the seller accepts those.
function canAcceptTrade(t, myUid) {
    if (!t || t.status !== 'pending' || !myUid) return false;
    // Open offers: anyone except the creator may claim, first come first
    // served. Visibility is already scoped by the room collections the
    // inbox listens to, so "anyone" means anyone sharing the trade room.
    if (t.open === true) return (t.createdBy || t.buyerUid || t.sellerUid) !== myUid;
    if (t.buyerUid !== myUid && t.sellerUid !== myUid) return false;
    const creator = t.createdBy || t.buyerUid;
    return myUid !== creator;
}
function updateCustomBuyPreview() {
    const preview = document.getElementById('customBuyPreview');
    const hint = document.getElementById('customBuyHint');
    if (!preview) return;
    const sellerSel = document.getElementById('customBuySeller');
    const asset = document.getElementById('customBuyAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('customBuyQty')?.value || '1', 10);
    const price = Math.round(parseFloat(String(document.getElementById('customBuyPrice')?.value || '0').replace(/,/g, '')) || 0);
    const opt = sellerSel?.selectedOptions?.[0];
    const isOpen = isOpenOfferValue(sellerSel);
    const sellerName = isOpen ? 'Anyone (open offer)' : (opt?.dataset?.username || opt?.textContent?.split(' —')[0] || 'seller');
    const sellerData = isOpen ? undefined : (latestLeaderboardData || []).find(p => (p._id && p._id === opt?.dataset?.uid) || p.username === sellerName);
    const sellerQty = isOpen ? qty : getSellerQty(sellerData, asset);
    const myCash = getCurrentCashTotal();
    const roomScope = currentRoomCode ? `room ${currentRoomCode}` : 'the lobby';
    // Same financing the accept/settle path uses: minimum down, rest on loan.
    const fin = tradeFinancing(price);
    const moneyLine = price > 0
        ? `You pay $${fin.down.toLocaleString()} cash now` +
          (fin.loan > 0 ? ` + $${fin.loan.toLocaleString()} on your loan` : ' (no loan room left)') +
          ` — cash $${myCash.toLocaleString()} → $${(myCash - fin.down).toLocaleString()}`
        : 'No money changes hands';
    preview.innerHTML = isOpen
        ? `${moneyLine}<br>Anyone in ${roomScope} may accept<br>Price: $${price.toLocaleString()} for ${qty} × ${asset}`
        : `${moneyLine}<br>Seller ${sellerName}: ${asset} ${sellerQty} → ${sellerQty - qty} after sale<br>Price: $${price.toLocaleString()} for ${qty} × ${asset}`;
    let err = '';
    if (!sellerSel || !sellerSel.value) err = 'Pick a seller.';
    else if (!Number.isFinite(qty) || qty <= 0) err = 'Quantity must be ≥1.';
    else if (!Number.isFinite(price) || price < 0) err = 'Price must be ≥0.';
    else if (sellerQty < qty) err = `Seller only has ${sellerQty} ${asset}.`;
    else if (!fin.affordable) err = `You need $${fin.down.toLocaleString()} cash down (have $${myCash.toLocaleString()}).`;
    if (hint) { hint.textContent = err; hint.classList.toggle('hidden', !err); }
    const confirm = document.getElementById('confirmCustomBuy');
    if (confirm) confirm.disabled = !!err;
}
// Trade popups: side-by-side buttons open the buy/sell modals. Refresh
// the counterparty dropdowns on open (plus on every snapshot) so they
// track who's actually online. Selection-preserving via prev-restore.
function showCustomBuyModal() {
    fillAssetSelect('customBuyAsset');
    refreshCustomBuySellers();
    resetTradePriceToBase('customBuyPrice', 'customBuyQty', document.getElementById('customBuyAsset')?.value || 'Hay');
    updateCustomBuyPreview();
    document.getElementById('tradeModal')?.classList.remove('hidden');
    setTradeTab('buy');
}
function hideCustomBuyModal() {
    document.getElementById('tradeModal')?.classList.add('hidden');
}
let tradeListenerUnsub = null;
let seenTradeIds = new Set();
// Consecutive failed buyer auto-applies per trade (in-memory only: a reload
// restarts the count, which is fine — the persisted applied-IDs stay primary).
const tradeApplyFails = {};
const MAX_BUYER_APPLY_FAILS = 5;
// Retry-chain timer: onSnapshot only re-renders on DATA change, so a counter
// incremented inside the render would stall at 1 and warnings/staleness would
// never resolve. While buyer applies keep failing, re-poll fresh (never act
// on a stale snapshot). Cleared on every (re)subscribe, so room switches and
// leaves can never leak or double-subscribe.
let tradeRetryTimer = null;
// Trades already applied locally survive reloads (otherwise a refresh would
// re-apply every historical accepted trade and duplicate qty/cash).
try {
    const stored = JSON.parse(localStorage.getItem('farmingGameAppliedTrades') || '[]');
    if (Array.isArray(stored)) stored.forEach(id => seenTradeIds.add(id));
} catch {}
// Accepted-offer confirmations dismissed from MY inbox only (local): the
// trade doc stays put so the counterparty's settlement poll still sees it.
const dismissedTrades = new Set();
try {
    const storedDismissed = JSON.parse(localStorage.getItem('farmingGameDismissedTrades') || '[]');
    if (Array.isArray(storedDismissed)) storedDismissed.forEach(id => { if (typeof id === 'string') dismissedTrades.add(id); });
} catch {}
function dismissTrade(tradeId) {
    if (!tradeId) return;
    dismissedTrades.add(tradeId);
    try {
        localStorage.setItem('farmingGameDismissedTrades', JSON.stringify([...dismissedTrades].slice(-200)));
    } catch {}
    startTradeListener(); // re-poll + re-render without the dismissed line
}
function markTradeApplied(tradeId) {
    seenTradeIds.add('applied-' + tradeId);
    try {
        const arr = [...seenTradeIds].filter(s => s.startsWith('applied-')).slice(-200);
        localStorage.setItem('farmingGameAppliedTrades', JSON.stringify(arr));
    } catch {}
}
// An offer belongs to the game that was running when it was created. Compare
// against MY OWN game clock (same device, always valid) — never against
// another device's timestamps. Offers predating my game (self-reset, host
// reset I followed) are refused, never applied.
function tradeInCurrentGame(t) {
    try {
        const created = new Date(t.createdAt || 0).getTime();
        if (!Number.isFinite(created) || !created) return true;
        const gameStart = Number(data?.game?.createdAt) || 0;
        if (!gameStart) return true;
        return created >= gameStart - 60 * 1000;
    } catch { return true; }
}
// Only auto-apply recently accepted trades, and never ones settled before the
// current game started (those belong to a previous board, e.g. fresh device
// with no applied-ID history). Persisted applied IDs are the primary guard.
function isRecentTrade(t, maxAgeMs = 24 * 60 * 60 * 1000) {
    const ts = new Date(t.updatedAt || t.createdAt || 0).getTime();
    if (!Number.isFinite(ts) || (Date.now() - ts) >= maxAgeMs) return false;
    try {
        const gameStart = Number(data?.game?.createdAt) || 0;
        if (gameStart && ts < gameStart - 60 * 1000) return false;
    } catch {}
    return true;
}

// Buyer financing for player trades: same terms as buying from the bank —
// at least downPct% (default 20%) in cash, the rest on the loan up to the
// debt cap. When the cap leaves less loan room, the cash side grows (the
// down payment is a minimum, never a fixed 20%). Shared by the accept check,
// the preview and the actual settle so all three agree.
function tradeFinancing(price) {
    const p = Math.max(0, Math.round(Number(price) || 0));
    if (p === 0) return { price: 0, down: 0, loan: 0, affordable: true };
    const downPct = Math.min(100, Math.max(0, Number(roomEcon().downPct) || 0)) / 100;
    const debtRoom = Math.max(0, debtCap() - getCurrentLoanTotal());
    const minDown = Math.ceil(p * downPct);
    const loan = Math.max(0, Math.min(p - minDown, debtRoom));
    const down = p - loan;
    return { price: p, down, loan, minDown, debtRoom, affordable: down <= getCurrentCashTotal() + 0.005 };
}
function applyLocalTrade(trade, role) {
    const qty = Number(trade.qty || 0);
    const price = Number(trade.price || 0);
    const asset = trade.asset || 'Hay';
    const qtyKey = getAssetQtyKey(asset);
    const classMap = { Hay:'qty-hay', Grain:'qty-grain', Fruit:'qty-fruit', Farm:'qty-farm', Cows:'qty-cows', Harvester:'qty-harvester', Tractor:'qty-tractor' };
    const targetClass = classMap[qtyKey] || 'qty-hay';
    const cell = document.querySelector(`.${targetClass}`);
    if (!cell) return false;
    const tradeCashBefore = ledgerLen('cash');
    const tradeLoanBefore = ledgerLen('loan');
    let cur = parseInt(cell.textContent || '0', 10) || 0;
    if (role === 'buyer') {
        // Down payment now, rest on the loan (see tradeFinancing).
        const fin = tradeFinancing(price);
        if (!fin.affordable) return false;
        if (fin.down > 0) addCashTransactionValue(-fin.down, `Bought ${qty} ${asset}`);
        if (fin.loan > 0) addLoanTransactionValue(fin.loan, `Bought ${qty} ${asset} loan`);
        cell.textContent = String(cur + qty);
    } else {
        // seller: bonus cows aren't sellable stock — only qty above the
        // ridge-bonus floor can go (farm cows and everything else: all of it).
        const floor = isRanchCowsAsset(asset) ? ranchBonusFloor() : 0;
        if (cur - floor < qty) return false;
        cell.textContent = String(cur - qty);
        if (price !== 0) addCashTransactionValue(price, `Sold ${qty} ${asset}`);
    }
    // Trades settle as one undoable action (both ledger legs + qty move).
    pushUndoAction({
        label: `Trade: ${role === 'buyer' ? 'bought' : 'sold'} ${qty} ${asset} $${price.toLocaleString()}`,
        cash: ledgerLen('cash') - tradeCashBefore,
        loan: ledgerLen('loan') - tradeLoanBefore,
        qty: { targetClass, delta: role === 'buyer' ? qty : -qty }
    });
    calculateNet();
    populateRollTable();
    saveQuantitiesToLocalStorage();
    return true;
}

function renderTradeInbox(trades) {
    const box = document.getElementById('tradeInbox');
    if (!box) return;
    const myUid = auth.currentUser?.uid || '';
    // Actionable offers: I'm a party and I didn't create it. My own pending
    // offers wait on the other side (outgoing). Legacy offers were
    // buyer-created, so the seller still accepts those.
    const incoming = trades.filter(t => t.status === 'pending' && canAcceptTrade(t, myUid));
    const outgoing = trades.filter(t => t.status === 'pending' && (t.buyerUid === myUid || t.sellerUid === myUid) && !canAcceptTrade(t, myUid));
    const acceptedForMe = trades.filter(t => t.status === 'accepted' && (t.buyerUid === myUid || t.sellerUid === myUid) && !seenTradeIds.has('applied-'+t.id) && isRecentTrade(t));
    // apply accepted trades that I haven't applied locally yet (buyer side applies on accept, seller already applied on accept)
    // This handles buyer applying after seller accepts
    let failedApplies = 0;
    acceptedForMe.forEach(t => {
        if (t.buyerUid === myUid && !seenTradeIds.has('applied-'+t.id)) {
            // Offers from before my current game are never auto-applied.
            if (!tradeInCurrentGame(t)) return;
            // buyer applies now if not already
            const ok = applyLocalTrade(t, 'buyer');
            if (ok) { markTradeApplied(t.id); delete tradeApplyFails[t.id]; }
            else { tradeApplyFails[t.id] = (tradeApplyFails[t.id] || 0) + 1; failedApplies++; }
        } else if (t.sellerUid === myUid && !seenTradeIds.has('applied-'+t.id)) {
            // Seller side settles here when the BUYER accepted (sell offers):
            // the seller never clicked, so nothing applied yet. Buy offers
            // applied at accept-click time, making this a no-op safety net.
            if (!tradeInCurrentGame(t)) return;
            const ok = applyLocalTrade(t, 'seller');
            if (ok) { markTradeApplied(t.id); delete tradeApplyFails[t.id]; }
            else { tradeApplyFails[t.id] = (tradeApplyFails[t.id] || 0) + 1; failedApplies++; }
        }
    });
    // Forget fail counts for trades that are gone or settled.
    const liveIds = new Set(acceptedForMe.map(t => t.id));
    Object.keys(tradeApplyFails).forEach(id => { if (!liveIds.has(id)) delete tradeApplyFails[id]; });
    let html = '';
    if (incoming.length) {
        html += `<div class="font-bold mb-1">Incoming trade offers</div>`;
        incoming.forEach(t => {
            // Direction-aware line: buy offers want my goods, sell offers offer theirs.
            // Open offers name no counterparty: the acceptor takes the empty side.
            const isOpen = t.open === true;
            const line = isOpen
                ? (!t.buyerUid
                    ? `${t.sellerName} offers ${t.qty} ${t.asset} for $${Number(t.price).toLocaleString()} — open to anyone`
                    : `${t.buyerName} wants ${t.qty} ${t.asset} for $${Number(t.price).toLocaleString()} — open to anyone`)
                : (t.buyerUid === myUid
                ? `${t.sellerName} offers ${t.qty} ${t.asset} for $${Number(t.price).toLocaleString()}`
                : `${t.buyerName} wants ${t.qty} ${t.asset} for $${Number(t.price).toLocaleString()}`);
            const role = isOpen ? (!t.buyerUid ? 'buyer' : 'seller') : (t.buyerUid === myUid ? 'buyer' : 'seller');
            // Merged inbox: tag offers that live outside my current trade room.
            const scopeTag = (t.roomCode && t.roomCode !== tradeRoomCode())
                ? ` (${t.roomCode === LOBBY_ROOM_CODE ? 'lobby' : `room ${t.roomCode}`})` : '';
            html += `<div class="flex items-center justify-between gap-2 py-1 border-b border-yellow-100">
                <span>${line}${scopeTag} — you are ${role}</span>
                <span class="flex gap-1">
                  <button data-accept="${t.id}" class="px-2 py-1 bg-green-600 text-white rounded text-xs">Accept</button>
                  <button data-reject="${t.id}" class="px-2 py-1 bg-gray-300 rounded text-xs">Reject</button>
                </span>
            </div>`;
        });
    }
    if (outgoing.length) {
        html += `<div class="font-bold mt-2 mb-1">Outgoing — waiting for them</div>`;
        outgoing.forEach(t => {
            const line = t.sellerUid === myUid
                ? `${t.qty} ${t.asset} to ${t.buyerName} for $${Number(t.price).toLocaleString()} — pending`
                : `${t.qty} ${t.asset} from ${t.sellerName} for $${Number(t.price).toLocaleString()} — pending`;
            html += `<div class="py-1 border-b border-yellow-100 flex items-center justify-between gap-2"><span>${line}</span><button data-reject="${t.id}" class="px-1.5 py-0.5 text-gray-500 hover:text-gray-800 text-sm leading-none" title="Cancel this offer">×</button></div>`;
        });
    }
    // Live auctions: highest bid wins when the creator closes. Bid rows
    // for everyone else, Close for the creator.
    const auctions = trades.filter(t => t.status === 'auction');
    if (auctions.length) {
        html += `<div class="font-bold mt-2 mb-1">Auctions — highest bid wins at close</div>`;
        auctions.forEach(t => {
            const bids = Array.isArray(t.bids) ? t.bids : [];
            const top = bids.length ? bids.reduce((a, b) => (Number(b.amount) || 0) > (Number(a.amount) || 0) ? b : a) : null;
            const scopeTag = (t.roomCode && t.roomCode !== tradeRoomCode())
                ? ` (${t.roomCode === LOBBY_ROOM_CODE ? 'lobby' : `room ${t.roomCode}`})` : '';
            const line = top
                ? `${t.sellerName} auctions ${t.qty} ${t.asset} — high bid $${Number(top.amount).toLocaleString()} by ${top.name} (${bids.length} bid${bids.length === 1 ? '' : 's'})`
                : `${t.sellerName} auctions ${t.qty} ${t.asset} — opens at $${Number(t.price).toLocaleString()}, no bids yet`;
            const controls = t.sellerUid === myUid
                ? `<button data-close-auction="${t.id}" class="px-2 py-1 bg-yellow-600 text-white rounded text-xs">Close</button>`
                : `<span class="flex gap-1 items-center"><input data-bid-input="${t.id}" type="text" inputmode="numeric" placeholder="Your bid" autocomplete="off" class="w-24 p-1 border border-gray-300 rounded text-xs" /><button data-bid="${t.id}" class="px-2 py-1 bg-yellow-500 hover:bg-yellow-600 text-white rounded text-xs">Bid</button></span>`;
            html += `<div class="flex items-center justify-between gap-2 py-1 border-b border-yellow-100"><span>${line}${scopeTag}</span>${controls}</div>`;
        });
    }
    const justAccepted = trades.filter(t => t.status === 'accepted' && (Date.now() - new Date(t.updatedAt||t.createdAt).getTime() < 15000) && (t.buyerUid===myUid || t.sellerUid===myUid) && !dismissedTrades.has(t.id));
    justAccepted.forEach(t => {
        const role = t.sellerUid===myUid ? 'sold' : 'bought';
        html += `<div class="text-xs text-green-700 mt-1 flex items-center justify-between gap-2"><span>✓ ${role} ${t.qty} ${t.asset} for $${Number(t.price).toLocaleString()} ${t.sellerUid===myUid?'to '+t.buyerName:'from '+t.sellerName}</span><button data-dismiss="${t.id}" class="px-1.5 py-0.5 text-gray-500 hover:text-gray-800 text-sm leading-none" title="Clear this confirmation">×</button></div>`;
    });
    // A stuck side used to retry silently forever. Keep retrying (cash or
    // stock may arrive), but say so out loud — role-aware either way.
    acceptedForMe
        .filter(t => (tradeApplyFails[t.id] || 0) >= MAX_BUYER_APPLY_FAILS)
        .forEach(t => {
            html += t.buyerUid === myUid
                ? `<div class="text-xs text-red-700 mt-1">⚠ Can't afford ${t.qty} ${t.asset} from ${t.sellerName} ($${Number(t.price).toLocaleString()}) — still accepted, applies when you have cash.</div>`
                : `<div class="text-xs text-red-700 mt-1">⚠ Short on ${t.asset} for ${t.buyerName} (need ${t.qty}) — still accepted, applies when you restock.</div>`;
        });
    if (!html) { box.classList.add('hidden'); box.innerHTML=''; }
    else {
        box.innerHTML = html;
        box.classList.remove('hidden');
    }
    box.querySelectorAll('[data-accept]').forEach(b=> b.addEventListener('click', ()=> acceptTrade(b.dataset.accept)));
    box.querySelectorAll('[data-reject]').forEach(b=> b.addEventListener('click', ()=> rejectTrade(b.dataset.reject)));
    box.querySelectorAll('[data-dismiss]').forEach(b=> b.addEventListener('click', ()=> dismissTrade(b.dataset.dismiss)));
    box.querySelectorAll('[data-bid]').forEach(b=> b.addEventListener('click', ()=> placeBid(b.dataset.bid)));
    box.querySelectorAll('[data-close-auction]').forEach(b=> b.addEventListener('click', ()=> closeAuction(b.dataset.closeAuction)));
    // Keep polling fresh while buyer applies fail: the snapshot layer only
    // re-renders on data change, so without this the fail counter (and the
    // warning below, and the 15s confirmation lines) would freeze after one
    // attempt. Fresh resubscribe each tick — never renders stale data.
    // Scheduled even for an empty inbox so the count can't stall there either.
    if (failedApplies > 0 && !tradeRetryTimer) {
        tradeRetryTimer = setTimeout(() => { tradeRetryTimer = null; startTradeListener(); }, 2600);
    }
}

async function acceptTrade(tradeId) {
    if (!tradeId) return;
    // The doc lives under the room it was created in, which may differ
    // from my current room - resolve across inbox-known, mine, lobby.
    const found = await getTradeDoc(tradeId);
    if (!found) return;
    const { ref, data: t } = found;
    const myUid = auth.currentUser?.uid;
    if (!canAcceptTrade(t, myUid)) return;
    // Refuse offers from before my current game (pending across a reset).
    if (!tradeInCurrentGame(t)) {
        const s = document.getElementById('roomStatus');
        if (s) s.textContent = `Offer ${t.qty} ${t.asset} is from a previous game — ask for a re-offer.`;
        return;
    }
    // Open offers have one side unfilled: the acceptor takes whichever side
    // is open (buyer when no buyer yet, seller when no seller yet).
    const iAmBuyer = t.open === true ? !t.buyerUid : t.buyerUid === myUid;
    if (iAmBuyer) {
        // Buyer accepting: needs the down payment (min 20%) in cash; the rest
        // can ride on the loan, bounded by the debt cap.
        const fin = tradeFinancing(t.price);
        if (!fin.affordable) {
            const s = document.getElementById('roomStatus');
            if (s) s.textContent = `You need $${fin.down.toLocaleString()} cash down to accept`
                + (fin.loan > 0 ? ` ($${fin.loan.toLocaleString()} on your loan).` : ' — no loan room left.');
            return;
        }
    } else {
        // Seller accepting a buy offer: must hold the qty right now, not
        // counting ridge-bonus cows (they're earned property, never sellable).
        const available = isRanchCowsAsset(t.asset) ? sellableRanchCows() : myAssetQty(t.asset);
        if (available < Number(t.qty || 0)) {
            alert(`You only have ${available} sellable ${t.asset}, need ${t.qty}`);
            return;
        }
    }
    // Write FIRST, apply locally after. If the write fails nothing moved, so
    // retrying the accept can never deduct twice. (The local apply cannot fail
    // after the check above - same tick, no interleaving.)
    // Open offers also claim the empty side with my identity, so the
    // creator's settlement poll knows who took it.
    const claim = { status: 'accepted', updatedAt: new Date().toISOString() };
    if (t.open === true) {
        const myName = document.getElementById('editableUsername')?.innerText.trim() || (iAmBuyer ? 'buyer' : 'seller');
        if (iAmBuyer && !t.buyerUid) { claim.buyerUid = myUid; claim.buyerName = myName; }
        if (!iAmBuyer && !t.sellerUid) { claim.sellerUid = myUid; claim.sellerName = myName; }
    }
    try {
        await setDoc(ref, claim, { merge: true });
    } catch (e) {
        console.error('accept write failed', e);
        const s = document.getElementById('roomStatus');
        if (s) s.textContent = 'Accept failed: ' + roomErrorMessage(e);
        return;
    }
    // Open offers are first-come first-served with no transactions: verify
    // the claim is still mine after the write, so a simultaneous second
    // claimer backs out instead of duplicating goods. Last writer wins;
    // the loser's re-read shows the winner and they move nothing.
    if (t.open === true) {
        try {
            const confirm = await getDoc(ref);
            const c = confirm.exists() ? confirm.data() : {};
            const won = iAmBuyer ? c.buyerUid === myUid : c.sellerUid === myUid;
            if (!won) {
                const s = document.getElementById('roomStatus');
                if (s) s.textContent = 'Someone else claimed that open offer first.';
                startTradeListener();
                return;
            }
        } catch {}
    }
    // Apply my own side locally (seller removes qty/adds cash, buyer adds
    // qty/pays) - the counterparty settles via their poll listener.
    if (applyLocalTrade(t, iAmBuyer ? 'buyer' : 'seller')) markTradeApplied(t.id);
    try { navigator.vibrate && navigator.vibrate([10,30,10]); } catch {}
}
async function rejectTrade(tradeId) {
    if (!tradeId) return;
    const found = await getTradeDoc(tradeId);
    if (!found) return;
    const { ref } = found;
    const t = found.data;
    if (t.status !== 'pending') return;
    // Only the buyer (cancel) or the seller (decline) can reject — not third parties
    const myUid = auth.currentUser?.uid;
    if (t.sellerUid !== myUid && t.buyerUid !== myUid) return;
    await setDoc(ref, { status: 'rejected', updatedAt: new Date().toISOString() }, { merge: true });
}

// --- Auctions: open bidding on your property, highest bid wins at close ---
// An auction is a trades doc with status 'auction' (never 'pending', so the
// normal accept flow ignores it). Anyone sharing the trade room may bid;
// the creator closes whenever they like. Closing with a winner converts to
// an 'accepted' trade and the existing settlement machinery takes over
// (winner auto-applies on poll with a cash recheck, seller settles too).
function showAuctionModal() {
    fillAssetSelect('auctionAsset');
    const assetSel = document.getElementById('auctionAsset');
    if (assetSel) assetSel.value = 'Hay';
    const qtyEl = document.getElementById('auctionQty');
    if (qtyEl) qtyEl.value = '1';
    updateAuctionPreview();
    document.getElementById('tradeModal')?.classList.remove('hidden');
    setTradeTab('auction');
}
function hideAuctionModal() {
    document.getElementById('tradeModal')?.classList.add('hidden');
}
function updateAuctionPreview() {
    const preview = document.getElementById('auctionPreview');
    const hint = document.getElementById('auctionHint');
    if (!preview) return;
    const asset = document.getElementById('auctionAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('auctionQty')?.value || '1', 10);
    const start = Math.round(parseFloat(String(document.getElementById('auctionPrice')?.value || '0').replace(/,/g, '')) || 0);
    const { locked, myQty, sellable, err: stockErr } = sellableCheck(asset, qty);
    const roomScope = currentRoomCode ? `room ${currentRoomCode}` : 'the lobby';
    preview.innerHTML = `Auctioning ${qty} × ${asset}, opens at $${start.toLocaleString()} — anyone in ${roomScope} may bid. You hold ${myQty}.`;
    let err = stockErr;
    if (!Number.isFinite(start) || start < 0) err = 'Starting bid must be ≥$0.';
    if (hint) { hint.textContent = err; hint.classList.toggle('hidden', !err); }
    const confirm = document.getElementById('confirmAuction');
    if (confirm) confirm.disabled = !!err;
}
async function performAuction() {
    const asset = document.getElementById('auctionAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('auctionQty')?.value || '1', 10);
    const start = Math.round(parseFloat(String(document.getElementById('auctionPrice')?.value || '0').replace(/,/g, '')) || 0);
    const hint = document.getElementById('auctionHint');
    updateAuctionPreview();
    if (document.getElementById('confirmAuction')?.disabled) return;
    const sellableNow = isRanchCowsAsset(asset) ? sellableRanchCows() : myAssetQty(asset);
    if (sellableNow < qty) { if (hint) { hint.textContent = `Only ${sellableNow} sellable ${asset}.`; hint.classList.remove('hidden'); } return; }
    const tRoom = tradeRoomCode();
    if (!currentRoomCode) {
        try {
            await setDoc(doc(db, 'rooms', LOBBY_ROOM_CODE), {
                room_code: LOBBY_ROOM_CODE,
                createdAt: new Date().toISOString(),
                last_activity_at: new Date().toISOString(),
                status: 'Lobby',
            }, { merge: true });
        } catch {}
    }
    try {
        const tradeId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        await setDoc(doc(db, 'rooms', tRoom, 'trades', tradeId), {
            sellerUid: auth.currentUser.uid,
            sellerName: document.getElementById('editableUsername')?.innerText.trim() || 'seller',
            buyerUid: null,
            buyerName: null,
            asset: getAssetQtyKey(asset),
            qty,
            price: start,
            bids: [],
            roomCode: tRoom,
            status: 'auction',
            createdBy: auth.currentUser.uid,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        });
        hideAuctionModal();
        const status = document.getElementById('roomStatus');
        if (status) status.textContent = `Auction live: ${qty} ${asset} opens at $${start.toLocaleString()} — close it to sell to the highest bidder`;
    } catch (e) {
        console.error('auction create failed', e);
        if (hint) { hint.textContent = 'Auction failed: ' + roomErrorMessage(e); hint.classList.remove('hidden'); }
    }
}
async function placeBid(tradeId) {
    if (!tradeId) return;
    const input = document.querySelector(`[data-bid-input="${tradeId}"]`);
    const amount = Math.round(parseFloat(String(input?.value || '').replace(/,/g, '')) || 0);
    const status = document.getElementById('roomStatus');
    if (!(amount > 0)) { if (status) status.textContent = 'Enter a bid above $0.'; return; }
    if (wouldGoNegativeCash(-amount)) { if (status) status.textContent = `You need $${amount.toLocaleString()} cash to bid that.`; return; }
    const found = await getTradeDoc(tradeId);
    if (!found) return;
    const { ref, data: t } = found;
    const myUid = auth.currentUser?.uid;
    if (!myUid || t.sellerUid === myUid) return;
    if (t.status !== 'auction') { if (status) status.textContent = 'That auction already closed.'; startTradeListener(); return; }
    const seenBids = Array.isArray(t.bids) ? t.bids : [];
    const top = Math.max(Number(t.price) || 0, ...seenBids.map((b) => Number(b.amount) || 0));
    if (amount <= top) { if (status) status.textContent = `Bid must top the $${top.toLocaleString()} high bid.`; return; }
    const myName = document.getElementById('editableUsername')?.innerText.trim() || 'bidder';
    try {
        await setDoc(ref, {
            bids: [...seenBids, { uid: myUid, name: myName, amount, at: new Date().toISOString() }],
            price: amount,
            updatedAt: new Date().toISOString()
        }, { merge: true });
        if (input) input.value = '';
        if (status) status.textContent = `Bid $${amount.toLocaleString()} placed — highest so far.`;
    } catch (e) {
        console.error('bid failed', e);
        if (status) status.textContent = 'Bid failed: ' + roomErrorMessage(e);
    }
}
async function closeAuction(tradeId) {
    if (!tradeId) return;
    const found = await getTradeDoc(tradeId);
    if (!found) return;
    const { ref, data: t } = found;
    const myUid = auth.currentUser?.uid;
    if (!myUid || t.sellerUid !== myUid) return;
    if (t.status !== 'auction') { startTradeListener(); return; }
    const status = document.getElementById('roomStatus');
    const bids = Array.isArray(t.bids) ? t.bids : [];
    try {
        if (!bids.length) {
            await setDoc(ref, { status: 'rejected', updatedAt: new Date().toISOString() }, { merge: true });
            if (status) status.textContent = 'Auction cancelled — no bids.';
            return;
        }
        // Seller must still hold the stock (same floor rules as a sale).
        const available = isRanchCowsAsset(t.asset) ? sellableRanchCows() : myAssetQty(t.asset);
        if (available < Number(t.qty || 0)) {
            await setDoc(ref, { status: 'rejected', updatedAt: new Date().toISOString() }, { merge: true });
            if (status) status.textContent = `Auction cancelled — you no longer hold ${t.qty} ${t.asset}.`;
            return;
        }
        const top = bids.reduce((a, b) => (Number(b.amount) || 0) > (Number(a.amount) || 0) ? b : a);
        await setDoc(ref, {
            status: 'accepted',
            buyerUid: top.uid,
            buyerName: top.name,
            price: Number(top.amount) || 0,
            updatedAt: new Date().toISOString()
        }, { merge: true });
        if (status) status.textContent = `Sold ${t.qty} ${t.asset} to ${top.name} for $${Number(top.amount).toLocaleString()} — settling.`;
    } catch (e) {
        console.error('auction close failed', e);
        if (status) status.textContent = 'Close failed: ' + roomErrorMessage(e);
    }
}
function startTradeListener() {
    if (tradeListenerUnsub) { try{tradeListenerUnsub();}catch{} tradeListenerUnsub=null; }
    if (tradeListenerUnsubLobby) { try{tradeListenerUnsubLobby();}catch{} tradeListenerUnsubLobby=null; }
    if (tradeRetryTimer) { clearTimeout(tradeRetryTimer); tradeRetryTimer = null; }
    // Inbox listens to the current trade room AND the lobby. Trades live
    // under the room they were created in, but players drift between rooms -
    // listening to only one side made cross-room offers invisible and
    // therefore un-acceptable. Roomless players just get the lobby.
    // The per-room filter stays load-bearing: without it every room's
    // offers land in this inbox (and Accept would act on foreign trades).
    tradeSnapCache.primary = [];
    tradeSnapCache.lobby = [];
    const tRoom = tradeRoomCode();
    tradeListenerUnsub = watchTradeRoom(tRoom, 'primary');
    if (currentRoomCode) tradeListenerUnsubLobby = watchTradeRoom(LOBBY_ROOM_CODE, 'lobby');
    return tradeListenerUnsub;
}
// Second subscription for the lobby (only while in a named room) + merged
// snapshot cache. renderTradeInbox always sees the union, newest first.
let tradeListenerUnsubLobby = null;
const tradeSnapCache = { primary: [], lobby: [] };
// Last-rendered trades by id - accept/reject resolve the trade's own room
// from here, so a doc is never fetched from the wrong room's collection.
let lastTradesById = new Map();
function mergeAndRenderTrades() {
    const map = new Map();
    for (const t of tradeSnapCache.primary) map.set(t.id, t);
    for (const t of tradeSnapCache.lobby) { if (!map.has(t.id)) map.set(t.id, t); }
    const trades = [...map.values()];
    trades.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    lastTradesById = new Map(trades.map((t) => [t.id, t]));
    renderTradeInbox(trades);
}
function watchTradeRoom(roomCode, slot) {
    const q = query(collection(db, 'rooms', roomCode, 'trades'), where('roomCode', '==', roomCode));
    return onSnapshot(q, (snap) => {
        const trades = [];
        snap.forEach((d) => trades.push({ id: d.id, ...d.data() }));
        tradeSnapCache[slot] = trades;
        mergeAndRenderTrades();
    }, (e) => console.error('trade listener', e));
}
// A trade doc lives under the room it was created in - which may differ
// from the room I'm in now. Try the inbox-known room first, then mine,
// then the lobby.
function tradeDocRoom(tradeId) {
    return lastTradesById.get(tradeId)?.roomCode || tradeRoomCode();
}
async function getTradeDoc(tradeId) {
    const rooms = [tradeDocRoom(tradeId), tradeRoomCode(), LOBBY_ROOM_CODE];
    const seen = new Set();
    for (const r of rooms) {
        if (!r || seen.has(r)) continue;
        seen.add(r);
        try {
            const ref = doc(db, 'rooms', r, 'trades', tradeId);
            const snap = await getDoc(ref);
            if (snap.exists()) return { ref, data: { id: snap.id, ...snap.data() } };
        } catch {}
    }
    return null;
}

async function performCustomBuy() {
    const sellerSel = document.getElementById('customBuySeller');
    const asset = document.getElementById('customBuyAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('customBuyQty')?.value || '1', 10);
    const price = Math.round(parseFloat(String(document.getElementById('customBuyPrice')?.value || '0').replace(/,/g, '')) || 0);
    const hint = document.getElementById('customBuyHint');
    const opt = sellerSel?.selectedOptions?.[0];
    const isOpen = isOpenOfferValue(sellerSel);
    const sellerUid = isOpen ? null : (opt?.dataset?.uid || '');
    const sellerName = isOpen ? 'Anyone (open offer)' : (opt?.dataset?.username || '');
    // re-validate (preview state may be stale)
    updateCustomBuyPreview();
    if (document.getElementById('confirmCustomBuy')?.disabled) return;
    if (!isOpen && !sellerUid) { if (hint){hint.textContent='Seller not found (no UID).'; hint.classList.remove('hidden');} return; }
    if (!isOpen && sellerUid === auth.currentUser?.uid) { if (hint){hint.textContent='Cannot buy from yourself.'; hint.classList.remove('hidden');} return; }
    if (price !== 0 && wouldGoNegativeCash(-price)) { if (hint){hint.textContent='Not enough cash.'; hint.classList.remove('hidden');} return; }
    // Roomless trades go through the shared lobby room (created on demand).
    const tRoom = tradeRoomCode();
    if (!currentRoomCode) {
        try {
            await setDoc(doc(db, 'rooms', LOBBY_ROOM_CODE), {
                room_code: LOBBY_ROOM_CODE,
                createdAt: new Date().toISOString(),
                last_activity_at: new Date().toISOString(),
                status: 'Lobby',
            }, { merge: true });
        } catch {}
    }
    // create pending trade — seller must accept before property/money moves (accurate for both)
    const qtyKey = getAssetQtyKey(asset);
    try {
        const tradeId = `${Date.now()}-${Math.random().toString(36).slice(2,6)}`;
        await setDoc(doc(db, 'rooms', tRoom, 'trades', tradeId), {
            buyerUid: auth.currentUser.uid,
            buyerName: document.getElementById('editableUsername')?.innerText.trim() || 'buyer',
            sellerUid, sellerName, asset: qtyKey, qty, price,
            roomCode: tRoom,
            status: 'pending',
            open: isOpen === true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            // Creator stamp: the counterparty accepts. Buy offers are
            // buyer-created (seller accepts); sell offers are seller-created.
            createdBy: auth.currentUser.uid
        });
        hideCustomBuyModal();
        const status = document.getElementById('roomStatus');
        if (status) status.textContent = isOpen
            ? `Open offer posted: ${qty} ${asset} for $${price.toLocaleString()} — anyone in ${tRoom === LOBBY_ROOM_CODE ? 'the lobby' : `room ${tRoom}`} can accept`
            : `Offer sent to ${sellerName}: ${qty} ${asset} for $${price.toLocaleString()} — waiting for accept`;
    } catch (e) {
        console.error('trade create failed', e);
        if (hint){hint.textContent = 'Offer failed: ' + roomErrorMessage(e); hint.classList.remove('hidden');}
        return;
    }
}

// --- Custom Sell — offer your property to another player at a price you set ---
function refreshCustomSellBuyers() {
    const sel = document.getElementById('customSellBuyer');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';
    const others = counterpartiesHolding(document.getElementById('customSellAsset')?.value || 'Hay');
    addOpenOfferOption(sel);
    if (others.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = currentRoomCode ? 'No other players in this room yet' : 'No other players online yet';
        sel.appendChild(opt);
    } else {
        others.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p._id || p.username;
            opt.dataset.uid = p._id || '';
            opt.dataset.username = p.username;
            opt.textContent = `${p.username} (net $${(p.networth||0).toLocaleString()})`;
            sel.appendChild(opt);
        });
    }
    const wantSell = prev && [...sel.options].some(o => o.value === prev) ? prev
        : ([...sel.options].find(o => o.value && o.value !== 'OPEN' && o.value !== 'BANK')?.value
            ?? ([...sel.options].some(o => o.value === '') ? '' : sel.options[0]?.value));
    if (wantSell !== undefined) sel.value = wantSell;
    // The bank always buys, instantly, at half of base — no accept needed.
    const bank = document.createElement('option');
    bank.value = 'BANK';
    bank.dataset.uid = 'BANK';
    bank.dataset.username = 'Bank';
    bank.textContent = 'Bank — instant, half of base';
    sel.appendChild(bank);
    if (prev === 'BANK') sel.value = 'BANK';
    updateCustomSellPreview();
}
// Half of base value for bank sales: instant, non-negotiable.
function bankSellPrice(asset, qty) {
    return Math.max(0, Math.round(assetBasePrice(asset) * Math.max(0, qty || 0) / 2));
}
// Ridge-expansion rows have no qty cell (their qty lives inside Ranch Cows
// via the bonus), so they can never be directly traded or auctioned — the
// bearer instrument IS the ranch-cow row. Returns a block reason or ''.
function ridgeAssetBlock(asset) {
    return '';
}
// Sellable check shared by the sell form, its counterparty rows, and the
// auction form: ranch cows stop at the ridge-bonus floor (bonus cows are
// earned property, never sellable stock); everything else can go to zero.
function sellableCheck(asset, qty) {
    const locked = isRanchCowsAsset(asset) ? ranchBonusFloor() : 0;
    const myQty = myAssetQty(asset);
    const sellable = Math.max(0, myQty - locked);
    const blocked = ridgeAssetBlock(asset);
    if (blocked) return { locked, myQty, sellable: 0, err: blocked };
    let err = '';
    if (!Number.isFinite(qty) || qty <= 0) err = 'Quantity must be ≥1.';
    else if (sellable < qty) err = locked > 0
        ? `Only ${sellable} sellable (${locked} ridge bonus locked).`
        : `You only have ${myQty} ${asset}.`;
    return { locked, myQty, sellable, err };
}
function isBankBuyer() {
    const opt = document.getElementById('customSellBuyer')?.selectedOptions?.[0];
    return (opt?.dataset?.uid || '') === 'BANK';
}
function updateCustomSellPreview() {
    const preview = document.getElementById('customSellPreview');
    const hint = document.getElementById('customSellHint');
    if (!preview) return;
    const buyerSel = document.getElementById('customSellBuyer');    const asset = document.getElementById('customSellAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('customSellQty')?.value || '1', 10);
    const priceEl = document.getElementById('customSellPrice');
    const bank = isBankBuyer();
    // Bank price is fixed at half of base — show it locked, not editable.
    if (bank && priceEl) {
        priceEl.value = String(bankSellPrice(asset, qty));
        priceEl.disabled = true;
    } else if (priceEl) {
        priceEl.disabled = false;
    }
    const price = bank ? bankSellPrice(asset, qty)
        : Math.round(parseFloat(String(priceEl?.value || '0').replace(/,/g, '')) || 0);
    const opt = buyerSel?.selectedOptions?.[0];
    const isOpen = isOpenOfferValue(buyerSel);
    const buyerName = isOpen ? 'Anyone (open offer)' : (opt?.dataset?.username || opt?.textContent?.split(' (')[0] || 'buyer');
    // Ranch cows: only qty above the ridge-bonus floor can be sold.
    const { locked, myQty, sellable, err: stockErr } = sellableCheck(asset, qty);
    preview.innerHTML = `You: ${asset} ${myQty} → ${myQty - qty} after sale` +
        (locked > 0 ? ` (${locked} ridge bonus locked)` : '') +
        (isOpen
            ? `<br>Anyone in ${currentRoomCode ? `room ${currentRoomCode}` : 'the lobby'} may accept for $${price.toLocaleString()} (${qty} × ${asset})`
            : (bank ? `<br>Bank pays $${price.toLocaleString()} now — half of $${assetBasePrice(asset).toLocaleString()} base × ${qty}`
            : `<br>${buyerName} pays $${price.toLocaleString()} for ${qty} × ${asset}`));
    let err = stockErr;
    if (!buyerSel || !buyerSel.value) err = 'Pick a buyer.';
    else if (!Number.isFinite(price) || price < 0) err = 'Price must be ≥0.';
    if (hint) { hint.textContent = err; hint.classList.toggle('hidden', !err); }
    const confirm = document.getElementById('confirmCustomSell');
    if (confirm) {
        confirm.disabled = !!err;
        confirm.textContent = bank ? 'Sell to Bank' : 'Send offer';
    }
}
function showCustomSellModal() {
    fillAssetSelect('customSellAsset');
    refreshCustomSellBuyers();
    resetTradePriceToBase('customSellPrice', 'customSellQty', document.getElementById('customSellAsset')?.value || 'Hay');
    updateCustomSellPreview();
    document.getElementById('tradeModal')?.classList.remove('hidden');
    setTradeTab('sell');
}
function hideCustomSellModal() {
    document.getElementById('tradeModal')?.classList.add('hidden');
}
async function performCustomSell() {
    const buyerSel = document.getElementById('customSellBuyer');
    const asset = document.getElementById('customSellAsset')?.value || 'Hay';
    const qty = parseInt(document.getElementById('customSellQty')?.value || '1', 10);
    const price = Math.round(parseFloat(String(document.getElementById('customSellPrice')?.value || '0').replace(/,/g, '')) || 0);
    const hint = document.getElementById('customSellHint');
    const opt = buyerSel?.selectedOptions?.[0];
    const isOpen = isOpenOfferValue(buyerSel);
    const buyerUid = isOpen ? null : (opt?.dataset?.uid || '');
    const buyerName = isOpen ? 'Anyone (open offer)' : (opt?.dataset?.username || '');
    // re-validate (preview state may be stale)
    updateCustomSellPreview();
    if (document.getElementById('confirmCustomSell')?.disabled) return;
    // Bank sales settle instantly — no offer, no accept, one undo entry.
    if (isBankBuyer()) {
        const bankPrice = bankSellPrice(asset, qty);
        const qtyKey = getAssetQtyKey(asset);
        if (applyLocalTrade({ asset: qtyKey, qty, price: bankPrice }, 'seller')) {
            hideCustomSellModal();
            const status = document.getElementById('roomStatus');
            if (status) status.textContent = `Sold ${qty} ${asset} to the bank for $${bankPrice.toLocaleString()}`;
        } else if (hint) {
            hint.textContent = `Couldn't sell — check sellable ${asset}.`;
            hint.classList.remove('hidden');
        }
        return;
    }
    if (!isOpen && !buyerUid) { if (hint){hint.textContent='Buyer not found (no UID).'; hint.classList.remove('hidden');} return; }
    if (!isOpen && buyerUid === auth.currentUser?.uid) { if (hint){hint.textContent='Cannot sell to yourself.'; hint.classList.remove('hidden');} return; }
    const sellableNow = isRanchCowsAsset(asset) ? sellableRanchCows() : myAssetQty(asset);
    if (sellableNow < qty) { if (hint){hint.textContent=`Only ${sellableNow} sellable ${asset} (ridge bonus can't be sold).`; hint.classList.remove('hidden');} return; }
    // Roomless trades go through the shared lobby room (created on demand).
    const tRoom = tradeRoomCode();
    if (!currentRoomCode) {
        try {
            await setDoc(doc(db, 'rooms', LOBBY_ROOM_CODE), {
                room_code: LOBBY_ROOM_CODE,
                createdAt: new Date().toISOString(),
                last_activity_at: new Date().toISOString(),
                status: 'Lobby',
            }, { merge: true });
        } catch {}
    }
    // create pending trade — buyer must accept before property/money moves
    const qtyKey = getAssetQtyKey(asset);
    try {
        const tradeId = `${Date.now()}-${Math.random().toString(36).slice(2,6)}`;
        await setDoc(doc(db, 'rooms', tRoom, 'trades', tradeId), {
            buyerUid, buyerName,
            sellerUid: auth.currentUser.uid,
            sellerName: document.getElementById('editableUsername')?.innerText.trim() || 'seller',
            asset: qtyKey, qty, price,
            roomCode: tRoom,
            status: 'pending',
            open: isOpen === true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            createdBy: auth.currentUser.uid
        });
        hideCustomSellModal();
        const status = document.getElementById('roomStatus');
        if (status) status.textContent = isOpen
            ? `Open offer posted: ${qty} ${asset} for $${price.toLocaleString()} — anyone in ${tRoom === LOBBY_ROOM_CODE ? 'the lobby' : `room ${tRoom}`} can accept`
            : `Offer sent to ${buyerName}: ${qty} ${asset} for $${price.toLocaleString()} — waiting for accept`;
    } catch (e) {
        console.error('trade create failed', e);
        if (hint){hint.textContent = 'Offer failed: ' + roomErrorMessage(e); hint.classList.remove('hidden');}
        return;
    }
}

// Function to start Firestore real-time listener — room-scoped like imposterirl players by game_id
function startFirestoreListener() {
    if (roomListenerUnsub) { try { roomListenerUnsub(); } catch {} roomListenerUnsub = null; }
    // Room-scoped leaderboard: where(roomCode==current) then client-sort. Avoids composite index need.
    let q;
    if (currentRoomCode) {
        // Stable order (user_id is unique): without it PostgREST returns rows
        // in unspecified order, every poll looks "changed", and the table +
        // chart re-render continuously. Display order is client-sorted below.
        q = query(collection(db, 'leaderboard'), where('roomCode', '==', currentRoomCode), orderBy('user_id'));
    } else {
        q = query(collection(db, 'leaderboard'), orderBy('networth', 'desc'), limit(10));
    }
    roomListenerUnsub = onSnapshot(q, (querySnapshot) => {
        let leaderboardData = [];
        querySnapshot.forEach((docSnap) => {
            const d = docSnap.data();
            d._id = docSnap.id;
            leaderboardData.push(d);
        });
        if (currentRoomCode) {
            leaderboardData.sort((a, b) => (Number(b.networth) || 0) - (Number(a.networth) || 0));
            leaderboardData = leaderboardData.slice(0, 10);
        }
        updateLeaderboardTable(leaderboardData);
        updateProgressChart(leaderboardData);
        refreshPriceCells();
        // keep custom-buy seller list fresh
        if (typeof refreshCustomBuySellers === 'function') refreshCustomBuySellers();
    }, (error) => {
        console.error('Firestore listener error:', error);
    });
    return roomListenerUnsub;
}

// Start the Firestore listener and seed net-worth history once auth is ready
authReady
    .then(() => {
        ensureHistorySeeded();
        startFirestoreListener();
        startTradeListener();
        // Room-doc listener too: fresh loads (?room= link or restored room)
        // otherwise never learn host, rules, or host resets (restartRoomListener
        // only runs on create/join/leave clicks).
        startRoomDocListener();
        // The initial calculation can run before anonymous auth finishes. Try
        // the current state once more so a cold start is not silently lost.
        const username = document.getElementById('editableUsername')?.innerText.trim();
        const totalWorth = getCurrentTotalWorthFromDOM();
        if (username && username !== 'Enter name' && totalWorth !== null) {
            scheduleLeaderboardSave(totalWorth);
        }
    })
    .catch((err) => console.error('Auth wait failed:', err));


function getCurrentTotalWorthFromDOM() {
    const totalWorthCell = document.querySelector('.total-worth');
    if (!totalWorthCell) return null;
    return parseFloat(totalWorthCell.textContent.replace(/,/g, '')) || 0;
}

function commitUsernameEdit() {
    const usernameCell = document.getElementById('editableUsername');
    if (!usernameCell) return;

    const trimmed = usernameCell.innerText.trim();
    if (trimmed === '') {
        usernameCell.innerText = 'Enter name';
        saveQuantitiesToLocalStorage();
        return;
    }

    saveQuantitiesToLocalStorage();

    const totalWorth = getCurrentTotalWorthFromDOM();
    if (totalWorth !== null) scheduleLeaderboardSave(totalWorth);
}


function makeEditableCellsExitOnEnter() {
    const editableElements = document.querySelectorAll('td.editable, span.editable');

    editableElements.forEach((el) => {
        if (el.dataset && el.dataset.exitOnEnterBound === '1') return;
        if (el.dataset) el.dataset.exitOnEnterBound = '1';

        const commit = () => {
            // Qty / other editable cells
            calculateNet();
            populateRollTable();
            saveQuantitiesToLocalStorage();
        };

        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                el.blur();
                commit();
            }
        });

        // "Tap outside" / click away
        el.addEventListener('blur', commit);
    });
}

// This function should be called during initial setup and whenever new editable cells are added
makeEditableCellsExitOnEnter();
function numberWithCommasAndDecimals(x) {
    // Whole dollars only — the game never deals in cents, so no ".00".
    // Name kept so the existing call sites don't change.
    const cleanInput = String(x).replace(/,/g, '');

    const numericValue = parseFloat(cleanInput);
    if (isNaN(numericValue)) {
        return '0';
    }

    return Math.round(numericValue).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Example usage:

// Payout cells stay masked (•••) until the player taps one: rolling should
// reveal what you earned, not advertise it beforehand. The real amount rides
// on the button's dataset so collecting needs no recompute.
const ROLL_MASK = '•••';
// Roll visibility is a HOST room rule (Show rolls), set only in room setup
// or Room Settings: visible table or masks until tapped. Default ON, so rooms
// from before the key show values.
function rollValuesVisible() {
    try {
        const r = currentRoomRules;
        if (!r || typeof r !== 'object') return true;
        return r.showrolls !== false;
    } catch { return true; }
}
function hideRollAmount(btn, formatted) {
    btn.dataset.amount = formatted;
    if (rollValuesVisible()) {
        btn.textContent = formatted;
        btn.classList.remove('is-masked');
        btn.removeAttribute('aria-label');
        return;
    }
    btn.textContent = ROLL_MASK;
    btn.classList.add('is-masked');
    btn.setAttribute('aria-label', 'Tap to reveal this payout');
}
function revealRollAmount(btn) {
    if (!btn || !btn.dataset.amount) return;
    btn.textContent = btn.dataset.amount;
    btn.classList.remove('is-masked');
    btn.removeAttribute('aria-label');
}
// Which roll-table row a qty stepper feeds (Harvester/Tractor move no row).
const QTY_CLASS_TO_CROP = {
    'qty-hay': 'Hay', 'qty-grain': 'Grain', 'qty-fruit': 'Fruit',
    'qty-farm': 'Cows', 'qty-cows': 'Cows'
};
function revealCropRowForQtyClass(targetClass) {
    const crop = QTY_CLASS_TO_CROP[targetClass];
    if (!crop) return;
    const row = [...document.querySelectorAll('.roll-table tr:not(:first-child)')]
        .find((r) => (r.cells[0]?.textContent || '').split(' ')[0] === crop);
    if (!row) return;
    row.querySelectorAll('button.roll-cell-button').forEach(revealRollAmount);
}
// Showing values after a change: a marked roll wins (that's the number the
// player is about to collect), otherwise the row they just edited.
function refreshRollReveal(targetClass) {
    const n = parseInt(document.querySelector('.roll-table')?.dataset.lastRoll || '', 10);
    if (n >= 1 && n <= 6) { revealRollColumn(n); return; }
    if (targetClass) revealCropRowForQtyClass(targetClass);
}
function populateRollTable() {
    // NEVER re-deals: the order comes from liveRollValues, which only
    // reshuffleRollTables() (a collected payout) replaces. Halving or
    // doubling a crop repaints amounts and must leave the deal untouched.
    // Fixed mode: classic ascending order always, never shuffled — 1 pays
    // worst, 6 best. Shuffle mode: a fresh random permutation per crop,
    // shuffled on load and re-dealt after every collected payout.
    // The legacy room shuffle below is only a fallback if no live order
    // exists yet.
    const baseValues = BASE_ROLL_VALUES;
    const fixed = fixedRollsOn();
    const rollValues = {};
    for (const k of Object.keys(baseValues)) {
        if (fixed) rollValues[k] = [...baseValues[k]];
        else if (liveRollValues && liveRollValues[k]) rollValues[k] = liveRollValues[k];
        else rollValues[k] = baseValues[k];
    }
    const helpEl = document.querySelector('.roll-help');
    if (helpEl) helpEl.textContent = fixed
        ? 'Fixed tables — roll 1 pays worst, roll 6 best, every time. Roll (real dice work too), then tap the payout — tap a crop name to halve or double it for that one roll'
        : 'Roll (real dice work too), then tap the payout — tap a crop name to halve or double it for that one roll; the table reshuffles after every payout';
    try { paintRollColumn(); } catch {}
    
    // Get the quantities from the contenteditable cells
    // Assuming these cells have an id or a specific class to identify them
    const quantities = {
      Hay: parseInt(document.querySelector('.qty-hay').textContent) || 0,
      Grain: parseInt(document.querySelector('.qty-grain').textContent) || 0,
      Fruit: parseInt(document.querySelector('.qty-fruit').textContent) || 0,
      Cows: (parseInt(document.querySelector('.qty-farm').textContent) || 0) +
        (parseInt(document.querySelector('.qty-cows').textContent) || 0),
      Tractor: parseInt(document.querySelector('.qty-tractor').textContent) || 0,
      Harvester: parseInt(document.querySelector('.qty-harvester').textContent) || 0
    };
  
    // Get all rows in the roll table except the header row
    const rollRows = document.querySelectorAll('.roll-table tr:not(:first-child)');
  
    rollRows.forEach((row, index) => {
      if (row.hasAttribute('data-corn-row')) {
        // The Corn row (added by the Corn ×2 toggle) pays doubled corn on
        // the grain quantity with grain's harvester bonus — never a manual
        // tap state of its own.
        const cornQty = quantities.Grain || 0;
        const cornHr = roomHarvest();
        const cornMult = 1 + Math.min(quantities.Harvester, cornHr.equipCap) * cornHr.equipRate;
        rollValues.Grain.forEach((value, rollIndex) => {
          const profit = cornQty * value * cornMult * 2;
          const payoutCell = row.cells[rollIndex + 1];
          if (!payoutCell) return;
          let payoutButton = payoutCell.querySelector('button.roll-cell-button');
          if (!payoutButton) {
            payoutCell.textContent = '';
            payoutButton = document.createElement('button');
            payoutButton.type = 'button';
            payoutButton.className = 'roll-cell-button';
            payoutCell.appendChild(payoutButton);
          }
          hideRollAmount(payoutButton, numberWithCommasAndDecimals(profit));
        });
        return;
      }      const assetType = row.cells[0].textContent.split(' ')[0]; // Get the asset type (Hay, Grain, etc.) without suffix
      const quantity = quantities[assetType] || 0; // Get the quantity for this asset type

            // Hay tiers + equipment bonuses are host settings (room doc);
            // defaults reproduce today's game (5+ => 1.5x, 10+ => 2x, +20%/unit cap 5).
            // (The Corn row above computes its own bonus inline.)
            const harvestRules = roomHarvest();
            let multiplier = 1;
            if (assetType === 'Hay') {
                if (quantity >= harvestRules.hayHighQty) multiplier = harvestRules.hayHighMult;
                else if (quantity >= harvestRules.hayMidQty) multiplier = harvestRules.hayMidMult;
                multiplier += Math.min(quantities.Tractor, harvestRules.equipCap) * harvestRules.equipRate;
            } else if (assetType === 'Grain') {
                multiplier += Math.min(quantities.Harvester, harvestRules.equipCap) * harvestRules.equipRate;
            }

            // Manual multiplier from tapping (Hay alone keeps a ×2 tap
            // state; corn doubles through its own row, never via Grain).
            // The Hay ×2 toggle above the table stacks with the tap state,
            // so toggle × tap-×2 pays ×4.
            const state = parseInt(row.cells[0].getAttribute('data-state') || 0);
            let manualMultiplier = 1;
            if (state === 1) manualMultiplier = 0.5;
            else if (state === 2 && assetType === 'Hay') manualMultiplier = 2;
            if (assetType === 'Hay' && document.querySelector('.roll-table')?.dataset.hayToggle2 === '1') {
                manualMultiplier *= 2;
            }
  
      // Calculate and populate the cells for each roll
      rollValues[assetType].forEach((value, rollIndex) => {
                const profit = quantity * value * multiplier * manualMultiplier; // Calculate the profit
                const payoutCell = row.cells[rollIndex + 1];
                if (!payoutCell) return;

                // Make each payout cell contain a real button so it behaves like a button on mobile.
                let payoutButton = payoutCell.querySelector('button.roll-cell-button');
                if (!payoutButton) {
                        payoutCell.textContent = '';
                        payoutButton = document.createElement('button');
                        payoutButton.type = 'button';
                        payoutButton.className = 'roll-cell-button';
                        payoutCell.appendChild(payoutButton);
                }

                hideRollAmount(payoutButton, numberWithCommasAndDecimals(profit)); // value kept, masked until tapped
      });
    });

    // Range hint per crop row: hovering a row shows the span of payouts on
    // offer in this deal (all six faces), without revealing which is which.
    try {
        const money = (n) => '$' + Math.round(n).toLocaleString();
        document.querySelectorAll('.roll-table tr:not(:first-child)').forEach((row) => {
            const vals = [...row.querySelectorAll('button.roll-cell-button')]
                .map((b) => parseFloat(String(b.dataset.amount || '').replace(/,/g, '')))
                .filter((n) => Number.isFinite(n));
            if (!vals.length) return;
            const lo = Math.min(...vals);
            const hi = Math.max(...vals);
            const range = lo === hi ? money(lo) : `${money(lo)} – ${money(hi)}`;
            const crop = (row.cells[0]?.textContent || '').split(' ')[0] || 'Crop';
            row.dataset.range = range;
            row.title = `${crop} pays ${range} this deal`;
        });
    } catch {}
  }

  
  // Call this function to populate the roll table when the page loads or when quantities update
  populateRollTable();
  
  // Attach an input event listener to each editable quantity cell to update the roll table on change
  document.querySelectorAll('#spreadsheet .editable').forEach(cell => {
    cell.addEventListener('input', populateRollTable);
  });
  // Hand-typed ranch cows snap back to the ridge-bonus floor on blur
  // (clamping mid-keystroke would fight the edit, so wait for blur).
  document.querySelector('.qty-cows')?.addEventListener('blur', () => {
      clampRanchCowsToFloor();
  });

// Call this function to populate the roll table when the page loads or when quantities update
populateRollTable();

// Journal-based undo: every money+qty mutation pushes ONE action entry and
// undo reverses the whole action (all ledger legs + qty/ridge deltas), so a
// buy can never be half-undone into free assets or forgiven debt.
const MAX_UNDO_ACTIONS = 50;

function getBaseState() {
    return {
        game: createGame(),
        qty: {
            Hay: 1,
            Grain: 1,
            Fruit: 0,
            Farm: 0,
            Cows: 0,
            Harvester: 0,
            Tractor: 0
        },
        ranchRidgeBonus: 0,
        ranchRidgeSelections: {
            ahtanum: 0,
            rattlesnake: 0,
            cascades: 0,
            toppenish: 0
        },
        transactions: {
            cash: [txEntry(5000, '')],
            loan: [txEntry(5000, '')]
        },
        // Journal-based undo: every money+qty mutation pushes ONE action;
        // undo reverses the whole action (all ledger legs + qty/ridge
        // deltas), never a single leg. Cleared on reset (fresh game).
        actionLog: [],
        // Personal year counter (Christmas advances it). Resets each game.
        playerYear: 1,
        username: ''
    };
}

let data = getBaseState();

// Legacy saves hold bare numeric strings; current entries are {id, v, note}
// objects. Normalize both into objects with a unique stable id so every
// entry can be tracked across save/merge/backfill.
function normalizeLedger(savedList, fallback) {
    if (!Array.isArray(savedList)) return fallback;
    const seen = new Set();
    return savedList.map((e) => {
        const rawId = e && typeof e === 'object' && e.id != null ? String(e.id).trim() : '';
        let id = rawId;
        if (!id || seen.has(id)) id = newEntryId('tx');
        seen.add(id);
        if (e && typeof e === 'object') {
            return { id, v: String(e.v ?? ''), note: String(e.note || '') };
        }
        return { id, v: String(e ?? ''), note: '' };
    });
}
// Split-brain merge: a second device wrote a different gameId after ours
// started (offline overlap, fresh login mid-game). Union both ledgers by
// value+note (newest first, capped) and concatenate histories/rolls, so
// neither side's entries vanish — totals re-derive from the merged lists.
// Qty/holdings stay local (positional state, not ledger state).
function mergeRemoteLedger(remote) {
    try {
        const key = (e) => `${txAmount(e)}|${txNote(e)}`;
        for (const side of ['cash', 'loan']) {
            const mine = normalizeLedger(data.transactions?.[side], []);
            const theirs = normalizeLedger(remote?.transactions?.[side], []);
            const seen = new Set(mine.map(key));
            for (const e of theirs) {
                if (!seen.has(key(e))) { mine.push(e); seen.add(key(e)); }
            }
            data.transactions[side] = normalizeLedger(mine, []).slice(0, 200);
        }
        if (Array.isArray(remote.history)) {
            const have = new Set((myHistoryCache || []).map(p => p.t));
            for (const p of remote.history) {
                if (p && Number.isFinite(p.t) && !have.has(p.t)) myHistoryCache.push({ t: p.t, v: Number(p.v) || 0 });
            }
            myHistoryCache = capHistoryPoints(normalizeHistoryPoints(myHistoryCache));
        }
        if (Array.isArray(remote.rollLog)) adoptRemoteRollLog(remote.rollLog);
        syncRollLogFromLedger();
        updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });
        updateTotals();
        calculateNet();
        try { saveQuantitiesToLocalStorage(); } catch {}
    } catch {}
}
function normalizeSavedState(savedData) {
    const baseState = getBaseState();
    const saved = savedData && typeof savedData === 'object' ? savedData : {};
    return {
        ...baseState,
        ...saved,
        game: normalizeGame(saved.game, baseState.game.createdAt),
        qty: { ...baseState.qty, ...(saved.qty || {}) },
        transactions: {
            cash: normalizeLedger(saved.transactions?.cash, baseState.transactions.cash),
            loan: normalizeLedger(saved.transactions?.loan, baseState.transactions.loan)
        },
        // Undo journal survives reload (capped); drop malformed entries.
        actionLog: Array.isArray(saved.actionLog)
            ? saved.actionLog.filter(a => a && typeof a === 'object').slice(-MAX_UNDO_ACTIONS)
            : [],
        ranchRidgeSelections: normalizeRidgeCounts(saved.ranchRidgeSelections),
        // Personal year counter: whole numbers, never below Year 1.
        playerYear: Math.max(1, Math.floor(Number(saved.playerYear) || baseState.playerYear)),
        // Roll log rides the save so the charts survive a reload. Only
        // well-formed faces persist; ids ride along so post-reload undo
        // still matches the right dot (rollSeq is re-seeded past the max
        // restored id on load).
        rolls: Array.isArray(saved.rolls)
            ? saved.rolls.filter(r => r && Number(r.v) >= 1 && Number(r.v) <= 6).slice(-500)
            : []
    };
}

function updateGameClockDisplay() {
    const display = document.getElementById('gameTimeDisplay');
    if (!display || !data?.game) return;
    const elapsed = roomGameElapsed(Date.now());
    const duration = clampGameDuration(data.game.durationMs);
    display.textContent = `Game time: ${formatGameTime(Math.min(elapsed, duration))} / ${formatGameTime(duration)}`;
    display.title = `Started ${new Date(data.game.createdAt).toLocaleString()}`;
    // Seasons move with the clock: cheap guarded recompute, DOM only on change.
    try { refreshPriceCells(); } catch {}
}

function startGameClock() {
    if (gameClockTimer) clearInterval(gameClockTimer);
    updateGameClockDisplay();
    gameClockTimer = setInterval(updateGameClockDisplay, 1000);
}

// Bonus cows granted per owned ridge. Ridges are repeat-buyable property,
// so ranchRidgeSelections maps key -> owned COUNT (see normalizeRidgeCounts).
const RIDGE_BONUS_BY_KEY = {
    ahtanum: 2,
    rattlesnake: 3,
    cascades: 4,
    toppenish: 5
};

function getRanchRidgeBonusFromSelections(selections) {
    if (!selections) return 0;
    return Object.keys(RIDGE_BONUS_BY_KEY).reduce((sum, key) => {
        const count = Math.max(0, Math.floor(Number(selections[key]) || 0));
        return sum + count * RIDGE_BONUS_BY_KEY[key];
    }, 0);
}

// Ridge bonus cows are earned property, not sellable stock: the ranch-cows
// cell (and every path that lowers it) may never drop below this floor.
// Bonus cows settle last — only qty above the floor can be sold or stepped
// away. `data` may still be seeding on first paint, so default to 0.
function ranchBonusFloor() {
    try {
        return Math.max(0, Math.floor(Number(data.ranchRidgeBonus) || 0));
    } catch { return 0; }
}

function ranchCowsQty() {
    return parseInt(document.querySelector('.qty-cows')?.textContent || '0', 10) || 0;
}

function sellableRanchCows() {
    return Math.max(0, ranchCowsQty() - ranchBonusFloor());
}

// Snap the ranch-cows cell back up to the floor (used after hand-edits and
// legacy loads that predate the floor). No-op when already above it.
function clampRanchCowsToFloor() {
    const cell = document.querySelector('.qty-cows');
    if (!cell) return;
    const floor = ranchBonusFloor();
    if ((parseInt(cell.textContent || '0', 10) || 0) < floor) {
        cell.textContent = String(floor);
        calculateNet();
        populateRollTable();
        saveQuantitiesToLocalStorage();
    }
}

function isRanchCowsAsset(asset) {
    return String(asset || '').toLowerCase() === 'cows';
}

// Ridges are multi-buy property: selections hold OWNED COUNTS, not flags.
// Legacy saves stored booleans (true = owned once) — coerced on load.
function normalizeRidgeCounts(saved) {
    const counts = {};
    Object.keys(RIDGE_BONUS_BY_KEY).forEach((key) => {
        const raw = saved?.[key];
        const n = typeof raw === 'boolean' ? (raw ? 1 : 0) : Math.floor(Number(raw) || 0);
        counts[key] = Math.max(0, n);
    });
    return counts;
}

function updateUpgradedRidgesDisplay() {
    const displayEl = document.getElementById('upgradedRidgesDisplay');
    const ranchCowsQty = parseInt(document.querySelector('.qty-cows')?.textContent || '0', 10) || 0;
    const ridgeBonus = data.ranchRidgeBonus || 0;
    const upgradedRidges = Math.max(0, ranchCowsQty - ridgeBonus);
    if (displayEl) displayEl.textContent = `Ridge Expansions: ${upgradedRidges}`;
    // Owned counts per ridge (ridges are repeat-buyable; the menu is
    // display-only, buying happens through the buy modal).
    document.querySelectorAll('[data-ridge-owned]').forEach((el) => {
        const key = el.getAttribute('data-ridge-owned');
        const n = Math.max(0, Math.floor(Number(data.ranchRidgeSelections?.[key]) || 0));
        el.textContent = `x${n}`;
    });
}

function saveQuantitiesToLocalStorage() {
    // Update quantities from the page
    const cowsCell = document.querySelector('.qty-cows');
    // Never persist ranch cows below the ridge-bonus floor. Don't fight an
    // in-progress hand-edit (blur snaps it back); just save the floor value.
    const cowsQty = Math.max(parseInt(cowsCell?.textContent || '0', 10) || 0, ranchBonusFloor());
    if (cowsCell && document.activeElement !== cowsCell && cowsCell.textContent !== String(cowsQty)) {
        cowsCell.textContent = String(cowsQty);
    }
    data.qty = {
        Hay: parseInt(document.querySelector('.qty-hay').textContent) || 0,
        Grain: parseInt(document.querySelector('.qty-grain').textContent) || 0,
        Fruit: parseInt(document.querySelector('.qty-fruit').textContent) || 0,
        Farm: parseInt(document.querySelector('.qty-farm').textContent) || 0,
        Cows: cowsQty,
        Harvester: parseInt(document.querySelector('.qty-harvester').textContent) || 0,
        Tractor: parseInt(document.querySelector('.qty-tractor').textContent) || 0
    };
    
    const usernameCell = document.getElementById('editableUsername');
    data.username = usernameCell.innerText.trim() === 'Enter name' ? '' : usernameCell.innerText.trim();

    // Ridge ownership only changes through the buy modal (which sets counts
    // and bonus together); recompute here as a consistency guard.
    data.ranchRidgeBonus = getRanchRidgeBonusFromSelections(data.ranchRidgeSelections);

    // Transactions are already maintained in the global data object
    // Don't read from DOM as it only shows 10 entries
    // Save the updated data to localStorage
    localStorage.setItem('farmingGameData', JSON.stringify(data));
}

  
function getTransactionData(transactionClass) {
    const transactionCells = document.querySelectorAll(`.${transactionClass}`);
    const transactions = Array.from(transactionCells).map(cell => cell.textContent);
    // Save all transactions - totals need to reflect all entries
    return transactions;
}
 
document.querySelectorAll('.cash-transaction, .loan-transaction').forEach(cell => {
    cell.addEventListener('blur', saveQuantitiesToLocalStorage);
});

function loadFromLocalStorage() {
    const savedData = localStorage.getItem('farmingGameData');
    if (savedData) {
        const loadedData = JSON.parse(savedData);
        // Update the global data object
        data = normalizeSavedState(loadedData);
        // Persist the normalized game metadata so legacy saves keep one stable
        // creation time and game id across both load paths and future reloads.
        localStorage.setItem('farmingGameData', JSON.stringify(data));
        // Restore this device's roll log so the charts survive reloads.
        // Re-seed the id counter past the highest restored id — otherwise
        // new rolls would reuse ids and undo could pop the wrong dot.
        try {
            rollLog = Array.isArray(loadedData?.rolls) ? loadedData.rolls.slice(-500) : [];
            let top = 0;
            for (const r of rollLog) {
                const id = Number(r && r.id) || 0;
                if (id > top) top = id;
            }
            rollSeq = Math.max(rollSeq, top);
        } catch { rollLog = []; }
        // Backfill any rolls that exist only as ledger notes (old cached
        // clients wrote the payout note without a roll_log entry).
        try { ensureRollLogIds(); syncRollLogFromLedger(); } catch {}
        // Blank slate: the peek browser had started a half-finished game (localStorage
        // from an old deploy with stray quantities). Fresh visitors get Hay 1 / Grain 1 /
        // everything else 0 — matching the in-repo defaults in index.html.
        try {
            // Fresh installs: localStorage exists (settings were touched) but
            // no farm was ever started, so every qty is 0 including Hay/Grain.
            // A real played game always has Hay/Grain >= 1 (or Christmas
            // history) — without that, reset to the in-repo starting farm.
            const q = loadedData.qty || {};
            const touched = ['Hay', 'Grain', 'Fruit', 'Farm', 'Cows', 'Harvester', 'Tractor']
                .map((k) => Number(q[k]) || 0);
            const farmStarted = touched[0] >= 1 || touched[1] >= 1
                || (Array.isArray(loadedData.transactions?.cash) && loadedData.transactions.cash.length > 1);
            if (!farmStarted) data.qty = { ...baseState.qty };
        } catch {}
        // Apply quantity data to the page
        document.querySelector('.qty-hay').textContent = data.qty.Hay.toString();
        document.querySelector('.qty-grain').textContent = data.qty.Grain.toString();
        document.querySelector('.qty-fruit').textContent = data.qty.Fruit.toString();
        // Ensure you have a .qty-farm and .qty-cows class elements in your HTML
        document.querySelector('.qty-farm').textContent = data.qty.Farm.toString();
        document.querySelector('.qty-cows').textContent = data.qty.Cows.toString();
        document.querySelector('.qty-harvester').textContent = data.qty.Harvester.toString();
        document.querySelector('.qty-tractor').textContent = data.qty.Tractor.toString();

        // Restore ranch ridge selection (do not re-apply bonus; qty already includes it)
        data.ranchRidgeBonus = typeof loadedData.ranchRidgeBonus === 'number'
            ? loadedData.ranchRidgeBonus
            : getRanchRidgeBonusFromSelections(data.ranchRidgeSelections);
        // Pre-floor saves may hold fewer cows than the owned bonus (bonus
        // cows were sellable then). Restore the floor — the bonus is paid
        // property and can never be sold away.
        const floor = ranchBonusFloor();
        if ((Number(data.qty.Cows) || 0) < floor) {
            data.qty.Cows = floor;
            document.querySelector('.qty-cows').textContent = String(floor);
            localStorage.setItem('farmingGameData', JSON.stringify(data));
        }

        // Ridge ownership restores from data; the menu shows owned counts
        // (refreshed by updateUpgradedRidgesDisplay below).
        
        // Update the transaction lists
        updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });
        populateRollTable();
        const usernameCell = document.getElementById('editableUsername');
        usernameCell.innerText = data.username || 'Enter name';
        // Debugging: Log out loaded transaction data
        updateTotals();
        calculateNet();
        updatePlayerYearLine();
        updateUpgradedRidgesDisplay();
        recordHistoryPoint(getCurrentTotalWorthFromDOM() || 0);
    } else {
        // First run: seed with a default starting state.
        data = getBaseState();
        localStorage.setItem('farmingGameData', JSON.stringify(data));

        document.querySelector('.qty-hay').textContent = data.qty.Hay.toString();
        document.querySelector('.qty-grain').textContent = data.qty.Grain.toString();
        document.querySelector('.qty-fruit').textContent = data.qty.Fruit.toString();
        document.querySelector('.qty-farm').textContent = data.qty.Farm.toString();
        document.querySelector('.qty-cows').textContent = data.qty.Cows.toString();
        document.querySelector('.qty-harvester').textContent = data.qty.Harvester.toString();
        document.querySelector('.qty-tractor').textContent = data.qty.Tractor.toString();

        updateTransactionLists({ cash: data.transactions.cash, loan: data.transactions.loan });

        const usernameCell = document.getElementById('editableUsername');
        usernameCell.innerText = 'Enter name';

        populateRollTable();
        updateTotals();
        calculateNet();
        updatePlayerYearLine();
        recordHistoryPoint(getCurrentTotalWorthFromDOM() || 0);
    }
    startGameClock();
}

function updateTransactionLists(transactionsData) {
    const table = document.getElementById('financialTable'); // Ensure this is the correct ID of your table

    // Clear existing transactions except the first row which is for input
    clearTransactionsExceptFirst('cash-transaction');
    clearTransactionsExceptFirst('loan-transaction');

    // Define a function to update a single transaction list
    const updateSingleTransactionList = (transactions, transactionClass) => {
        const safeTransactions = Array.isArray(transactions) ? transactions : [];
        const noteClass = transactionClass.includes('cash') ? 'cash-note' : 'loan-note';
        // Limit transactions to last 10
        const limitedTransactions = safeTransactions.slice(0, 10);
        limitedTransactions.forEach((entry, index) => {
            // Table layout in index.html:
            // Row 0 = cash/loan inputs
            // Row 1 = Note / Transaction / Total headers
            // Row 2 = first transaction row
            let row = table.rows[index + 2];
            if (!row) {
                row = table.insertRow();
                createTransactionCell(row, 'cash-note', '', false);
                createTransactionCell(row, 'cash-transaction', '', false);
                createTransactionCell(row, 'cash-total');
                createTransactionCell(row, 'loan-note', '', false);
                createTransactionCell(row, 'loan-transaction', '', false);
                createTransactionCell(row, 'loan-total', '', false);
            }

            // Update the cell value for the transaction
            const transactionCell = row.querySelector(`.${transactionClass}`);
            if (transactionCell) {
                // Apply formatting only if the value is not an empty string
                const amount = txAmount(entry);
                const cellContent = !Number.isFinite(amount) ? '' : numberWithCommasAndDecimals(amount);
                transactionCell.textContent = cellContent;
            }
            // And its memo: what the transaction was for.
            const noteCell = row.querySelector(`.${noteClass}`);
            if (noteCell) {
                const note = txNote(entry);
                noteCell.textContent = note;
                if (note) noteCell.title = note;
                else noteCell.removeAttribute('title');
            }
        });
    };

    // Update both cash and loan transactions
    updateSingleTransactionList(transactionsData.cash, 'cash-transaction');
    updateSingleTransactionList(transactionsData.loan, 'loan-transaction');
    try { renderLinkedLedger(); } catch {}

    // Remove any rows beyond the first 10 transaction rows
    // Row 0 = cash/loan inputs, Row 1 = transaction headers, Row 2 = first transaction
    const maxRows = 12; // 2 header rows + 10 transaction rows
    while (table.rows.length > maxRows) {
        table.deleteRow(table.rows.length - 1);
    }
}

// Make sure to call updateTransactionList whenever you load the data from localStorage
// For example:
loadFromLocalStorage();

// Function to show the modal
function showModal() {
    document.getElementById('resetModal').classList.remove('hidden');
}

// Function to hide the modal
function hideModal() {
    document.getElementById('resetModal').classList.add('hidden');
}

// Function to show the extra rules modal
function showExtraRulesModal() {
    try { renderExtraRulesLive(); } catch {}
    document.getElementById('extraRulesModal').classList.remove('hidden');
}
// Extra Rules modal shows LIVE room values (not hardcoded defaults) so
// regular players can see the host's actual rules: which boxes are on,
// the equipment bonus math, and the economy/harvest numbers in force.
function renderExtraRulesLive() {
    const rules = normalizeRules(currentRoomRules);
    const line = document.getElementById('activeRulesLine');
    if (line) {
        const on = RULE_KEYS.filter((k) => !!rules[k]);
        line.innerHTML = on.length
            ? `Active in ${currentRoomCode ? `room ${currentRoomCode}` : 'this game'}: <strong>${on.map((k) => RULE_LABELS[k] || k).join(' · ')}</strong>`
            : `Standard game — no market rules on${currentRoomCode ? ` in room ${currentRoomCode}` : ''}.`;
    }
    const h = roomHarvest();
    const tiers = document.getElementById('hayTierList');
    if (tiers) {
        tiers.innerHTML =
            `<li>If Hay quantity is <strong>${h.hayMidQty}–${h.hayHighQty - 1}</strong>, apply a <strong>${h.hayMidMult}×</strong> multiplier.</li>` +
            `<li>If Hay quantity is <strong>${h.hayHighQty}+</strong>, apply a <strong>${h.hayHighMult}×</strong> multiplier.</li>` +
            `<li>Otherwise, apply <strong>1×</strong>.</li>`;
    }
    const eq = document.getElementById('equipBonusList');
    if (eq) {
        const pct = Math.round(h.equipRate * 100);
        eq.innerHTML =
            `<li><strong>Tractors</strong> increase hay gain by <strong>+${pct}% per tractor</strong> additively, up to ${h.equipCap} tractors (+${pct * h.equipCap}%).</li>` +
            `<li><strong>Harvesters</strong> increase grain gain by <strong>+${pct}% per harvester</strong> additively, up to ${h.equipCap} harvesters (+${pct * h.equipCap}%).</li>`;
    }
    const e = roomEcon();
    const econ = document.getElementById('econLiveLine');
    if (econ) econ.innerHTML = `<strong>Economy</strong> ${rules.customecon ? '☑' : '☐'} — max loan $${e.debtCap.toLocaleString()}, interest ${e.interestPct}%, min down ${e.downPct}%.`;
    const harv = document.getElementById('harvestLiveLine');
    if (harv) harv.innerHTML = `<strong>Harvest</strong> ${rules.customharvest ? '☑' : '☐'} — hay tiers ${h.hayMidQty}→×${h.hayMidMult} / ${h.hayHighQty}→×${h.hayHighMult}, equipment +${Math.round(h.equipRate * 100)}%/unit cap ${h.equipCap}.`;
}

// Function to hide the extra rules modal
function hideExtraRulesModal() {
    document.getElementById('extraRulesModal').classList.add('hidden');
}

// Pay/gain modal state is declared with the other top-level state (see
// isGainMode / payModeSelection / gainModeSelection above) — see note there.

// Function to update modal title and button text based on mode
function updateModalForMode() {
    const titleElement = document.getElementById('pay-per-acre-title');
    const confirmButton = document.getElementById('confirmPayPerAcre');
    
    if (isGainMode) {
        if (titleElement) titleElement.textContent = 'Gain Per Acre';
        if (confirmButton) confirmButton.textContent = 'Gain';
    } else {
        if (titleElement) titleElement.textContent = 'Pay Per Acre';
        if (confirmButton) confirmButton.textContent = 'Pay';
    }
}

// Function to show the pay per acre modal
function showPayPerAcreModal() {
    document.getElementById('payPerAcreModal').classList.remove('hidden');
    // Exact totals are one-shot per visit — never carry a stale value in.
    const customInput = document.getElementById('payPerAcreCustom');
    if (customInput) customInput.value = '';
    
    // Restore the selection based on current mode
    const selection = isGainMode ? gainModeSelection : payModeSelection;
    
    // Remove selected class from all buttons
    document.querySelectorAll('.pay-acre-button').forEach(btn => btn.classList.remove('selected'));
    
    // Find and select the appropriate button
    const buttonToSelect = document.querySelector(`.pay-acre-button[data-pay-type="${selection.payType}"][data-per-acre="${selection.perAcre}"]`);
    if (buttonToSelect) {
        buttonToSelect.classList.add('selected');
    }
    
    updatePayPerAcreDisplay();
}

// Function to hide the pay per acre modal
function hidePayPerAcreModal() {
    document.getElementById('payPerAcreModal').classList.add('hidden');
}

// Function to show the pay off loan modal
function showPayOffLoanModal() {
    const modal = document.getElementById('payOffLoanModal');
    modal.classList.remove('hidden');
    
    // Update displays
    const currentCash = getCurrentCashTotal();
    const currentLoan = getCurrentLoanTotal();
    const maxPayoff = Math.min(currentCash, currentLoan);
    
    document.getElementById('currentLoanDisplay').textContent = `Current Loan: $${currentLoan.toLocaleString()}`;
    document.getElementById('currentCashDisplay').textContent = `Available Cash: $${currentCash.toLocaleString()}`;
    document.getElementById('maxPayoffDisplay').textContent = `Max Payoff: $${maxPayoff.toLocaleString()}`;
    
    // Set slider to max payoff
    const slider = document.getElementById('loanPayoffSlider');
    if (slider) {
        slider.min = 0;
        slider.max = maxPayoff;
        slider.value = maxPayoff;
        updateLoanPayoffDisplay();
        
        // Add event listener for slider changes
        slider.oninput = updateLoanPayoffDisplay;
    }
}

// Function to update the loan payoff display
function updateLoanPayoffDisplay() {
    const slider = document.getElementById('loanPayoffSlider');
    const display = document.getElementById('loanPayoffAmountDisplay');
    if (slider && display) {
        display.textContent = `$${parseFloat(slider.value).toLocaleString()}`;
    }
}

// Function to hide the pay off loan modal
function hidePayOffLoanModal() {
    document.getElementById('payOffLoanModal').classList.add('hidden');
}

// Function to perform loan payoff
function performPayOffLoan() {
    const slider = document.getElementById('loanPayoffSlider');
    const payoffAmount = parseFloat(slider.value) || 0;
    
    if (payoffAmount <= 0) {
        return;
    }
    
    const currentCash = getCurrentCashTotal();
    const currentLoan = getCurrentLoanTotal();
    const maxPayoff = Math.min(currentCash, currentLoan);
    
    if (payoffAmount > maxPayoff) {
        return;
    }
    
    // Subtract from both cash and loan
    const payoffCashBefore = ledgerLen('cash');
    const payoffLoanBefore = ledgerLen('loan');
    addCashTransactionValue(-payoffAmount, 'Pay off loan');
    addLoanTransactionValue(-payoffAmount, 'Pay off loan');
    pushUndoAction({
        label: `Pay off loan $${payoffAmount.toLocaleString()}`,
        cash: ledgerLen('cash') - payoffCashBefore,
        loan: ledgerLen('loan') - payoffLoanBefore
    });
    
    // Update button states
    updateActionButtonStates();
}

// Event listener for the reset button — host-aware (imposterirl style: host controls reset)
document.getElementById('resetButton').addEventListener('click', (e) => {
    const title = document.getElementById('modal-title');
    const desc = document.querySelector('#resetModal .text-sm.text-gray-500');
    if (currentRoomCode && isHost) {
        if (title) title.textContent = `Reset Room ${currentRoomCode}?`;
        if (desc) desc.textContent = 'Host will clear this room\'s leaderboard, trades, and start a fresh game for everyone in the room.';
    } else if (currentRoomCode && !isHost) {
        if (title) title.textContent = 'Reset My Game?';
        if (desc) desc.textContent = 'You are not host — this resets your own farm and leaderboard entry.';
    } else {
        if (title) title.textContent = 'Reset Game';
        if (desc) desc.textContent = 'Clears the global leaderboard for every player, then starts your farm fresh.';
    }
    showModal();
});

// Event listener for the extra rules button
document.getElementById('extraRulesButton').addEventListener('click', showExtraRulesModal);

// Event listener for the confirm reset button in the modal — host resets room, others reset self (imposterirl style)
document.getElementById('confirmReset').addEventListener('click', async (event) => {
    event.preventDefault();
    await resetGameSession();
    hideModal();
});

// Event listener for the cancel button in the modal
document.getElementById('cancelReset').addEventListener('click', (event) => {
    event.preventDefault();
    hideModal();
});

// Event listener for the close extra rules button
document.getElementById('closeExtraRules').addEventListener('click', (event) => {
    event.preventDefault();
    hideExtraRulesModal();
});

// Event listener for the pay per acre button
document.getElementById('payPerAcreBtn').addEventListener('click', (event) => {
    event.preventDefault();
    isGainMode = false;
    updateModalForMode();
    showPayPerAcreModal();
});

// Short on cash button (cell, left of Pay Per Acre): cash covers it → open
// the pay modal; cash short → borrow the $1,000 increment and pay it.
document.getElementById('shortOnCashBtn')?.addEventListener('click', (event) => {
    event.preventDefault();
    const total = currentPayPerAcreTotal();
    if (!(total > 0)) {
        isGainMode = false;
        updateModalForMode();
        showPayPerAcreModal();
        return;
    }
    updateTotals();
    if (getCurrentCashTotal() >= total) {
        isGainMode = false;
        updateModalForMode();
        showPayPerAcreModal();
        return;
    }
    const loan = expenseLoanAmount(total);
    if (getCurrentLoanTotal() + loan > debtCap()) {
        sayStatus(`Debt cap $${debtCap().toLocaleString()} blocks the $${loan.toLocaleString()} loan — pay down debt first.`);
        updateActionButtonStates();
        return;
    }
    if (borrowForExpense(total, 'Per-acre pay')) {
        undoToast(`Short on cash — borrowed $${loan.toLocaleString()}, paid $${total.toLocaleString()} per-acre cost (kept $0)`);
        updateActionButtonStates();
    }
});

// Event listener for the gain per acre button
document.getElementById('gainPerAcreBtn').addEventListener('click', (event) => {
    event.preventDefault();
    isGainMode = true;
    updateModalForMode();
    showPayPerAcreModal();
});

// Typing an exact total deselects the preset buttons; clearing it
// restores the stored preset selection on next open.
document.getElementById('payPerAcreCustom')?.addEventListener('input', () => {
    if (payCustomTotal() > 0) {
        document.querySelectorAll('.pay-acre-button').forEach(btn => btn.classList.remove('selected'));
    }
    updatePayPerAcreDisplay();
});

// --- Operating-expense gate: one bill is due after every roll -------------
// The roll's payout is collected first; then the player must handle an
// operating cost before continuing: per-acre, interest (with the same
// penalty-borrow as the Pay Interest button), a custom amount, or a $0
// conditional. Every paid leg notes 'Operating expense · <detail>' so the
// ledger says what it was for. No dismiss path: the game cannot continue
// unpaid.
// The per-acre modal can also be opened straight from the sheet (not via
// the gate). Cancelling there must NOT resurrect a gate that was never
// shown — only re-show when we actually came through the gate.
let opexRoll = null;
let opexPaid = null; // {asset, amount} — the roll's collected payout
let opexFromGate = false;
let opexExpectingPerAcre = false;
function showOpexGate(roll, paid) {
    opexRoll = roll;
    opexPaid = paid && Number.isFinite(Number(paid.amount)) ? { asset: String(paid.asset || 'Crop'), amount: Number(paid.amount) } : null;
    opexFromGate = true;
    const num = document.getElementById('opexRollNum');
    if (num) num.textContent = String(roll ?? '?');
    const got = document.getElementById('opexGotLine');
    if (got) {
        got.textContent = opexPaid
            ? `You collected ${opexPaid.asset} $${opexPaid.amount.toLocaleString()} on roll ${roll}.`
            : '';
        got.classList.toggle('is-linked', !!opexPaid);
    }
    const custom = document.getElementById('opexCustom');
    if (custom) custom.value = '';
    const hint = document.getElementById('opexHint');
    if (hint) hint.classList.add('hidden');
    try {
        updateTotals();
        const amt = document.getElementById('opexInterestAmt');
        if (amt) {
            const due = getCurrentInterestValue();
            amt.textContent = due > 0 ? `(due: $${due.toLocaleString()})` : '';
        }
    } catch {}
    const modal = document.getElementById('opexModal');
    if (modal) modal.classList.remove('hidden');
}
// --- Win check: $1M net worth after operating expenses takes the game ---
// Fires once per game, right after the expense gate closes (payout in,
// expense out — the settled number). Undo past the win re-arms it, so a
// take-back followed by a re-cross celebrates again (no silent wins).
// `var` (not let): undoLastAction is defined earlier in the file and reads
// this flag, so it must hoist to the top of the module scope.
var WIN_NET_WORTH = 1000000;
var winCelebrated = false;
function maybeCelebrateWin() {
    if (winCelebrated) return;
    const worth = getCurrentTotalWorthFromDOM();
    if (!(worth >= WIN_NET_WORTH)) return;
    winCelebrated = true;
    try {
        const name = (document.getElementById('editableUsername')?.innerText || '').trim();
        const who = name && name !== 'Enter name' ? name : 'You';
        const detail = document.getElementById('winDetail');
        if (detail) detail.textContent = `${who} reached $${Math.round(worth).toLocaleString()} net worth — first to $1M takes the game!`;
        document.getElementById('winModal')?.classList.remove('hidden');
    } catch {}
}
function hideWinModal() {
    document.getElementById('winModal')?.classList.add('hidden');
}
document.getElementById('winKeepPlayingBtn')?.addEventListener('click', () => hideWinModal());
document.getElementById('winResetBtn')?.addEventListener('click', async () => {
    hideWinModal();
    winCelebrated = false;
    try { document.getElementById('resetButton')?.click(); } catch {}
});
// Rematch: same room, fresh game, one tap. Host resets the room board;
// guests reset only their own farm — mirroring the normal reset paths.
// The room doc (and its rules) survives, so no re-setup needed.
// Share: copies a compact final-standings line for pasting anywhere.
document.getElementById('winRematchBtn')?.addEventListener('click', async () => {
    hideWinModal();
    winCelebrated = false;
    try {
        if (currentRoomCode && isHost) await resetRoomForHost();
        else await performReset({ keepRoom: !!currentRoomCode });
        undoToast(currentRoomCode ? `Rematch in room ${currentRoomCode} — good luck!` : 'New game — good luck!');
    } catch (e) { console.error('Rematch failed', e); }
});
document.getElementById('winShareBtn')?.addEventListener('click', async () => {
    try {
        const board = [...(latestLeaderboardData || [])].sort((a, b) => (Number(b.networth) || 0) - (Number(a.networth) || 0));
        const lines = board.slice(0, 8).map((p, i) => `${i + 1}. ${p.username || '?'} $${Math.round(Number(p.networth) || 0).toLocaleString()}`);
        const text = `Farming Game${currentRoomCode ? ` (room ${currentRoomCode})` : ''} — final:\n${lines.join('\n')}`;
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
        else throw new Error('no clipboard');
        undoToast('Results copied — paste them anywhere');
    } catch { undoToast('Copy failed — screenshot the board instead'); }
});
function hideOpexGate() {
    document.getElementById('opexModal')?.classList.add('hidden');
    opexRoll = null;
    opexPaid = null;
    opexFromGate = false;
    try { maybeCelebrateWin(); } catch {}
}
function opexNote(detail) {
    return detail ? `Operating expense · ${detail}` : 'Operating expense';
}
// After the four-choice gate: per-acre uses the existing modal flow so
// presets, borrow and validation all behave the same.
document.getElementById('opexPayAcreBtn')?.addEventListener('click', () => {
    const roll = opexRoll;
    const paid = opexPaid;
    hideOpexGate();
    opexFromGate = true;
    opexRoll = roll;
    opexPaid = paid;
    opexExpectingPerAcre = true;
    isGainMode = false;
    updateModalForMode();
    showPayPerAcreModal();
    try { undoToast('Pick your per-acre amount — it posts as an operating expense'); } catch {}
});
document.getElementById('opexInterestBtn')?.addEventListener('click', () => {
    updateTotals();
    const interest = getCurrentInterestValue();
    if (!(interest > 0)) {
        const cashBefore = ledgerLen('cash');
        pushUndoAction({
            label: `Operating expense · interest $0 (nothing due, roll ${opexRoll ?? '?'})`,
            cash: ledgerLen('cash') - cashBefore,
            loan: 0
        });
        updateActionButtonStates();
        hideOpexGate();
        undoToast('No interest due — $0 logged as an operating expense');
        return;
    }
    const currentCash = getCurrentCashTotal();
    if (currentCash < interest) {
        const loan = expenseLoanAmount(interest);
        if (getCurrentLoanTotal() + loan > debtCap()) {
            const hint = document.getElementById('opexHint');
            if (hint) {
                hint.textContent = `Debt cap $${debtCap().toLocaleString()} blocks the $${loan.toLocaleString()} loan — pay down debt first.`;
                hint.classList.remove('hidden');
            }
            updateActionButtonStates();
            return;
        }
        if (borrowForExpense(interest, opexNote(`interest, roll ${opexRoll ?? '?'}`))) {
            manualInterestOverride = null;
            updateTotals();
            updateActionButtonStates();
            hideOpexGate();
            undoToast(`Operating expense · interest $${interest.toLocaleString()} (borrowed, roll ${opexRoll ?? '?'}) — recorded`);
        }
        return;
    }
    const cashBefore = ledgerLen('cash');
    addCashTransactionValue(-interest, opexNote(`interest, roll ${opexRoll ?? '?'}`));
    manualInterestOverride = null;
    updateInterest();
    try { renderLinkedLedger(); } catch {}
    updateActionButtonStates();
    pushUndoAction({
        label: `Operating expense · interest $${interest.toLocaleString()} (roll ${opexRoll ?? '?'})`,
        cash: ledgerLen('cash') - cashBefore,
        loan: 0
    });
    hideOpexGate();
    undoToast(`Operating expense · interest $${interest.toLocaleString()} — recorded`);
});
document.getElementById('opexCustomBtn')?.addEventListener('click', () => {
    const el = document.getElementById('opexCustom');
    const n = Math.round(parseFloat(String(el?.value || '').replace(/,/g, '')) || 0);
    if (!(n > 0)) {
        const hint = document.getElementById('opexHint');
        if (hint) { hint.textContent = 'Enter an amount above $0, or use Conditional.'; hint.classList.remove('hidden'); }
        return;
    }
    updateTotals();
    if (getCurrentCashTotal() < n) {
        const loan = expenseLoanAmount(n);
        if (getCurrentLoanTotal() + loan > debtCap()) {
            const hint = document.getElementById('opexHint');
            if (hint) {
                hint.textContent = `Short $${(n - getCurrentCashTotal()).toLocaleString()} and the cap blocks the $${loan.toLocaleString()} loan — use Conditional or pay down debt.`;
                hint.classList.remove('hidden');
            }
            updateActionButtonStates();
            return;
        }
        if (borrowForExpense(n, opexNote(`custom, roll ${opexRoll ?? '?'}`))) {
            updateActionButtonStates();
            hideOpexGate();
            undoToast(`Operating expense · custom $${n.toLocaleString()} (borrowed) — recorded`);
        }
        return;
    }
    const cashBefore = ledgerLen('cash');
    addCashTransactionValue(-n, opexNote(`custom, roll ${opexRoll ?? '?'}`));
    try { renderLinkedLedger(); } catch {}
    updateActionButtonStates();
    pushUndoAction({
        label: `Operating expense · custom $${n.toLocaleString()} (roll ${opexRoll ?? '?'})`,
        cash: ledgerLen('cash') - cashBefore,
        loan: 0
    });
    hideOpexGate();
    undoToast(`Operating expense · custom $${n.toLocaleString()} — recorded`);
});
document.getElementById('opexCancelBtn')?.addEventListener('click', () => {
    hideOpexGate();
    try {
        const log = ensureActionLog();
        // The roll's payout is always the newest action (it just happened),
        // so popping once reverses the roll — never older history.
        const a = log[log.length - 1];
        if (a && a.cash > 0 && typeof undoLastAction === 'function') undoLastAction();
    } catch {}
    try { maskAllRollAmounts(); clearRollColumn(); } catch {}
    try { undoToast('Roll cancelled — nothing collected, nothing owed'); } catch {}
});
// Quick amounts inside the expense gate pay the expense directly (same
// signs, same cash/loan math) and close the gate — no typing needed.
(function wireOpexQuickRow() {
    const row = document.getElementById('opexQuickRow');
    if (!row || row.dataset.wired) return;
    row.dataset.wired = '1';
    const presets = ['+500', '+1000', '+1500', '+2000', '+3000', '+5000', '-500', '-1000', '-1500', '-2000', '-3000', '-5000'];
    for (const raw of presets) {
        const b = document.createElement('button');
        b.type = 'button';
        const neg = raw.startsWith('-');
        b.className = `px-1 py-1 rounded text-xs font-bold text-center border shadow-sm ${neg ? 'bg-gradient-to-b from-red-500 to-red-700 border-red-800 text-white hover:from-red-400 hover:to-red-600' : 'bg-gradient-to-b from-green-500 to-green-700 border-green-800 text-white hover:from-green-400 hover:to-green-600'}`;
        b.textContent = raw;
        b.setAttribute('data-opex-quick', raw);
        b.addEventListener('click', () => {
            const n = Math.abs(Number(raw) || 0);
            if (!(n > 0)) return;
            updateTotals();
            if (raw.startsWith('-')) {
                if (getCurrentCashTotal() < n) {
                    const hint = document.getElementById('opexHint');
                    if (hint) { hint.textContent = 'Not enough cash for that amount — pick a smaller one or use Conditional.'; hint.classList.remove('hidden'); }
                    return;
                }
                const cashBefore = ledgerLen('cash');
                addCashTransactionValue(-n, opexNote(`quick pay, roll ${opexRoll ?? '?'}`));
                try { renderLinkedLedger(); } catch {}
                pushUndoAction({ label: `Operating expense · quick pay $${n.toLocaleString()} (roll ${opexRoll ?? '?'})`, cash: ledgerLen('cash') - cashBefore, loan: 0 });
            } else {
                const cashBefore = ledgerLen('cash');
                addCashTransactionValue(n, opexNote(`quick gain, roll ${opexRoll ?? '?'}`));
                pushUndoAction({ label: `Operating expense · quick gain $${n.toLocaleString()} (roll ${opexRoll ?? '?'})`, cash: ledgerLen('cash') - cashBefore, loan: 0 });
            }
            updateActionButtonStates();
            hideOpexGate();
            undoToast(`${raw.startsWith('-') ? '−' : '+'}$${n.toLocaleString()} operating expense — recorded`);
        });
        row.appendChild(b);
    }
})();
// Short on cash: the main-screen flow covers "what I owe" with one tap —
// interest first (it is the canonical bill), else the custom box amount, else
// the plain penalty step loan. Same penalty math as the Pay Interest button.
document.getElementById('opexShortBtn')?.addEventListener('click', () => {
    updateTotals();
    const hint = document.getElementById('opexHint');
    const say = (msg) => { if (hint) { hint.textContent = msg; hint.classList.remove('hidden'); } };
    const interest = getCurrentInterestValue();
    let expense = 0;
    let note = '';
    if (interest > 0) { expense = interest; note = opexNote(`interest, roll ${opexRoll ?? '?'}`); }
    else {
        const customBox = document.getElementById('opexCustom');
        const custom = Math.round(parseFloat(String(customBox?.value || '').replace(/,/g, '')) || 0);
        if (custom > 0) { expense = custom; note = opexNote(`custom, roll ${opexRoll ?? '?'}`); }
    }
    if (!(expense > 0)) {
        const step = EXPENSE_LOAN_STEP || 1000;
        if (getCurrentLoanTotal() + step > debtCap()) {
            say(`Debt cap $${debtCap().toLocaleString()} blocks even the $${step.toLocaleString()} step loan — pay down debt first.`);
            updateActionButtonStates();
            return;
        }
        const cashBefore = ledgerLen('cash');
        const loanBefore = ledgerLen('loan');
        addLoanTransactionValue(step, 'Borrowed');
        addCashTransactionValue(step, opexNote(`short on cash, roll ${opexRoll ?? '?'}`));
        pushUndoAction({ label: `Operating expense · short on cash $${step.toLocaleString()} (borrowed, roll ${opexRoll ?? '?'})`, cash: ledgerLen('cash') - cashBefore, loan: ledgerLen('loan') - loanBefore });
        updateActionButtonStates();
        hideOpexGate();
        undoToast(`Operating expense · short on cash $${step.toLocaleString()} (borrowed) — recorded`);
        return;
    }
    if (borrowForExpense(expense, note)) {
        manualInterestOverride = null;
        updateTotals();
        updateActionButtonStates();
        hideOpexGate();
        undoToast(`Operating expense · short on cash $${expense.toLocaleString()} (borrowed) — recorded`);
    } else {
        say(`Debt cap $${debtCap().toLocaleString()} blocks the loan — pay down debt first.`);
        updateActionButtonStates();
    }
});
document.getElementById('opexZeroBtn')?.addEventListener('click', () => {
    const cashBefore = ledgerLen('cash');
    pushUndoAction({
        label: `Operating expense · conditional $0 (roll ${opexRoll ?? '?'})`,
        cash: ledgerLen('cash') - cashBefore,
        loan: 0
    });
    updateActionButtonStates();
    hideOpexGate();
    undoToast(`Conditional logged — $0 operating expense for roll ${opexRoll ?? '?'}`);
});

// Event listener for the confirm pay per acre button
// Mount St. Helens: the eruption preset — $100 for every acre held, paid in
// one tap (Total × $100 preset, then the normal pay path so undo/ledger and
// cash-floor rules still apply).
document.getElementById('mtStHelensBtn')?.addEventListener('click', (event) => {
    event.preventDefault();
    isGainMode = false;
    updateModalForMode();
    const preset = document.querySelector('.pay-acre-button[data-pay-type="total"][data-per-acre="100"]');
    if (preset) preset.click();
    const acres = getAcresForType('total');
    const total = acres * 100;
    if (!(total > 0)) { sayStatus('No acres to charge yet.'); return; }
    updateTotals();
    const cash = getCurrentCashTotal();
    if (cash < total) {
        sayStatus(`🌋 Mount St. Helens needs $${total.toLocaleString()} — short $${(total - cash).toLocaleString()}. Use Borrow to cover it.`);
        return;
    }
    document.getElementById('confirmPayPerAcre')?.click();
    undoToast(`🌋 Mount St. Helens — paid $100/acre on ${acres} acres ($${total.toLocaleString()})`);
});

document.getElementById('confirmPayPerAcre').addEventListener('click', (event) => {
    event.preventDefault();
    performPayPerAcre();
    hidePayPerAcreModal();
    // A per-acre payment through the expense gate counts as the roll's
    // operating expense, not a miscellaneous pay. Either way the gate is
    // over — but only a gate payment settles the roll (and may celebrate).
    if (opexExpectingPerAcre && opexFromGate) {
        hideOpexGate();
        try { undoToast('Operating expense posted — on with the next roll'); } catch {}
    }
    opexExpectingPerAcre = false;
    opexFromGate = false;
});

// Event listener for the borrow-for-expense button (pay mode, cash short:
// borrows the $1,000 increment, pays, closes on success)
document.getElementById('borrowPayPerAcreBtn')?.addEventListener('click', (event) => {
    event.preventDefault();
    if (isGainMode) return;
    const totalPayment = currentPayPerAcreTotal();
    if (!(totalPayment > 0)) return;
    if (borrowForExpense(totalPayment, 'Per-acre pay')) hidePayPerAcreModal();
});

// Event listener for the cancel pay per acre button
document.getElementById('cancelPayPerAcre').addEventListener('click', (event) => {
    event.preventDefault();
    hidePayPerAcreModal();
    // Bailing out of the per-acre modal mid-gate must not strand the roll:
    // the expense is still due, so the gate comes back — but only if we
    // actually came through the gate (sheet-opens cancel cleanly).
    if (opexExpectingPerAcre && opexFromGate) {
        opexExpectingPerAcre = false;
        try { showOpexGate(opexRoll, opexPaid); } catch {}
        try { undoToast('Pick another way to cover the operating expense'); } catch {}
    } else {
        opexExpectingPerAcre = false;
    }
});

// Event listener for the pay off loan button
document.getElementById('payOffLoanBtn').addEventListener('click', (event) => {
    event.preventDefault();
    showPayOffLoanModal();
});

// Event listener for the confirm pay off loan button
document.getElementById('confirmPayOffLoan').addEventListener('click', (event) => {
    event.preventDefault();
    performPayOffLoan();
    hidePayOffLoanModal();
});

// Event listener for the cancel pay off loan button
document.getElementById('cancelPayOffLoan').addEventListener('click', (event) => {
    event.preventDefault();
    hidePayOffLoanModal();
});

function updatePayPerAcreDisplay() {
    // A typed exact total overrides the preset per-acre selection.
    const custom = payCustomTotal();
    const selectedButton = document.querySelector('.pay-acre-button.selected');
    if (!selectedButton && !(custom > 0)) {
        const acresDisplay = document.getElementById('acresDisplay');
        const paymentDisplay = document.getElementById('paymentDisplay');
        if (acresDisplay) acresDisplay.textContent = 'Acres: 0';
        if (paymentDisplay) paymentDisplay.textContent = 'Total Payment: $0';
        return;
    }
    
    const payType = selectedButton?.getAttribute('data-pay-type');
    const perAcreValue = parseFloat(selectedButton?.getAttribute('data-per-acre')) || 0;
    
    const acres = selectedButton ? getAcresForType(payType) : 0;
    const totalPayment = custom > 0 ? custom : acres * perAcreValue;
    
    const acresDisplay = document.getElementById('acresDisplay');
    const paymentDisplay = document.getElementById('paymentDisplay');
    
    if (acresDisplay) {
        acresDisplay.textContent = custom > 0 ? 'Acres: exact total' : `Acres: ${acres.toLocaleString()}`;
    }
    if (paymentDisplay) {
        paymentDisplay.textContent = `Total Payment: $${totalPayment.toLocaleString()}`;
    }

    // Short on cash in pay mode? Offer the borrow button: the penalty loan
    // covering the expense (rounded up plus $1,000 of pure debt, no keep).
    // Hidden in gain mode and when cash covers.
    const borrowBtn = document.getElementById('borrowPayPerAcreBtn');
    const borrowHint = document.getElementById('borrowPayPerAcreHint');
    if (borrowBtn) {
        updateTotals();
        const loan = expenseLoanAmount(totalPayment);
        const show = !isGainMode && totalPayment > 0 && getCurrentCashTotal() < totalPayment;
        borrowBtn.classList.toggle('hidden', !show);
        borrowBtn.classList.toggle('inline-flex', show);
        if (borrowHint) borrowHint.classList.toggle('hidden', true);
        if (show) {
            const capOk = getCurrentLoanTotal() + loan <= debtCap();
            borrowBtn.textContent = `Borrow $${loan.toLocaleString()} (covers $${totalPayment.toLocaleString()})`;
            setButtonDisabled(borrowBtn, !capOk);
            if (borrowHint) {
                borrowHint.textContent = capOk
                    ? `Pays the $${totalPayment.toLocaleString()} now; the loan is all debt — you keep $0.`
                    : `Debt cap $${debtCap().toLocaleString()} blocks this loan.`;
                borrowHint.classList.toggle('hidden', false);
            }
        }
    }
}

// Add event listeners to pay per acre buttons
// Picking a preset clears any typed exact total (the two are exclusive).
document.querySelectorAll('.pay-acre-button').forEach(button => {
    button.addEventListener('click', function() {
        const customInput = document.getElementById('payPerAcreCustom');
        if (customInput) customInput.value = '';
        // Remove selected class from all buttons
        document.querySelectorAll('.pay-acre-button').forEach(btn => btn.classList.remove('selected'));
        // Add selected class to clicked button
        this.classList.add('selected');
        
        // Store the selection based on current mode
        const payType = this.getAttribute('data-pay-type');
        const perAcre = this.getAttribute('data-per-acre');
        if (isGainMode) {
            gainModeSelection = { payType, perAcre };
        } else {
            payModeSelection = { payType, perAcre };
        }
        
        // Update display
        updatePayPerAcreDisplay();
    });
});

function getAcresForType(type) {
    if (type === 'total') {
        return getTotalAcres();
    } else if (type === 'hay') {
        const qty = parseFloat(document.querySelector('.qty-hay').textContent) || 0;
        return qty * 10;
    } else if (type === 'grain') {
        const qty = parseFloat(document.querySelector('.qty-grain').textContent) || 0;
        return qty * 10;
    } else if (type === 'fruit') {
        const qty = parseFloat(document.querySelector('.qty-fruit').textContent) || 0;
        return qty * 5;
    }
    return 0;
}

function getTotalAcres() {
    let totalAcres = 0;
    // Hay, grain, fruit
    document.querySelectorAll('tr[data-acres-per-unit]').forEach(row => {
        const acresPerUnit = parseFloat(row.getAttribute('data-acres-per-unit')) || 0;
        const qtyCell = row.querySelector('.qty-cell span.editable');
        if (!qtyCell) return;
        const qtyRaw = qtyCell.textContent.replace(/,/g, '').trim();
        const qty = parseFloat(qtyRaw) || 0;
        totalAcres += qty * acresPerUnit;
    });
    return totalAcres;
}

function performPayPerAcre() {
    const custom = payCustomTotal();
    const selectedButton = document.querySelector('.pay-acre-button.selected');
    if (!(custom > 0) && !selectedButton) {
        return;
    }
    
    const payType = selectedButton?.getAttribute('data-pay-type');
    const perAcreValue = parseFloat(selectedButton?.getAttribute('data-per-acre')) || 0;
    const acres = selectedButton ? getAcresForType(payType) : 0;
    const totalPayment = custom > 0 ? custom : acres * perAcreValue;
    
    if (totalPayment <= 0) {
        return;
    }
    
    const currentCash = getCurrentCashTotal();
    const acreCashBefore = ledgerLen('cash');
    if (isGainMode) {
        // For gain mode, just add the amount
        addCashTransactionValue(totalPayment, 'Gain per acre');
        pushUndoAction({
            label: `Per-acre gain $${totalPayment.toLocaleString()}`,
            cash: ledgerLen('cash') - acreCashBefore,
            loan: 0
        });
    } else {
        // For pay mode, check if we have enough cash
        if (currentCash < totalPayment) {
            return;
        }
        // Pay the amount. Gate context is read before clearing: a gate
        // payment notes the roll, a sheet payment notes plainly.
        const viaGate = opexExpectingPerAcre && opexFromGate;
        addCashTransactionValue(-totalPayment, viaGate ? opexNote(`pay per acre, roll ${opexRoll ?? '?'}`) : 'Pay per acre');
        opexExpectingPerAcre = false;
        pushUndoAction({
            label: `Per-acre pay $${totalPayment.toLocaleString()}`,
            cash: ledgerLen('cash') - acreCashBefore,
            loan: 0
        });
    }
    
    // Update button states after transaction
    updateActionButtonStates();
}

// Exact total the player typed into the Pay Per Acre modal (overrides the
// preset per-acre buttons). Whole dollars, positive only.
function payCustomTotal() {
    const el = document.getElementById('payPerAcreCustom');
    const n = Math.round(parseFloat(String(el?.value || '').replace(/,/g, '')) || 0);
    return n > 0 ? n : 0;
}
// Current pay-mode total from the stored selection (what the modal opens
// with), so the cell button can act without opening the modal. A typed
// custom total wins over the preset selection.
function currentPayPerAcreTotal() {
    const custom = payCustomTotal();
    if (custom > 0) return custom;
    const perAcre = parseFloat(payModeSelection.perAcre) || 0;
    return (getAcresForType(payModeSelection.payType) || 0) * perAcre;
}
// Borrow the penalty loan covering the expense (helper above holds the
// terms). Cash sees only the expense in and out — no keep. Blocked by the
// debt cap. One undoable action covering every leg.
function borrowForExpense(expense, label) {
    const amount = Math.round(Number(expense) || 0);
    if (!(amount > 0)) return false;
    updateTotals();
    const loan = expenseLoanAmount(amount);
    if (getCurrentLoanTotal() + loan > debtCap()) return false;
    const cashBefore = ledgerLen('cash');
    const loanBefore = ledgerLen('loan');
    addLoanTransactionValue(loan, 'Borrowed');
    addCashTransactionValue(amount, label);
    addCashTransactionValue(-amount, label);
    pushUndoAction({
        label: `${label} $${amount.toLocaleString()} — borrowed $${loan.toLocaleString()} (kept $0)`,
        cash: ledgerLen('cash') - cashBefore,
        loan: ledgerLen('loan') - loanBefore
    });
    updateActionButtonStates();
    return true;
}

async function resetRoomForHost() {
    if (!currentRoomCode || !isHost) {
        document.getElementById('roomStatus').textContent = 'Only host can reset the room';
        return;
    }
    try {
        await authReady;
        invalidatePendingLeaderboardSaves();
        const resetWrite = leaderboardWriteQueue.then(async () => {
            // delete only this room's leaderboard entries + trades subcollection
            const qSnap = await getDocs(query(collection(db, 'leaderboard'), where('roomCode', '==', currentRoomCode)));
            const dels = [];
            qSnap.forEach(d => dels.push(deleteDoc(d.ref)));
            await Promise.all(dels);
            try {
                const tradesSnap = await getDocs(collection(db, 'rooms', currentRoomCode, 'trades'));
                const tDels = [];
                tradesSnap.forEach(d => tDels.push(deleteDoc(d.ref)));
                await Promise.all(tDels);
            } catch {}
        });
        leaderboardWriteQueue = resetWrite.catch((err)=>{ console.error('Error resetting room',err); return undefined; });
        await resetWrite;
        invalidatePendingLeaderboardSaves();
        // signal other clients to reset their local game too — mirror imposterirl resetGameForNewRound via room doc
        const resetAt = new Date().toISOString();
        await setDoc(doc(db, 'rooms', currentRoomCode), { lastHostResetAt: resetAt, last_activity_at: resetAt }, { merge: true });
        try { localStorage.setItem('lastSeenHostResetAt_'+currentRoomCode, resetAt); } catch {}
        // local host reset too
        await performReset({ keepRoom: true });
        document.getElementById('roomStatus').textContent = `Room ${currentRoomCode} reset by host`;
        hideModal();
    } catch (err) { console.error('Error resetting room', err); }
}

// Global mode (no room): Game Reset clears the GLOBAL leaderboard for
// everyone, then starts this player's farm fresh. In-room resets stay
// room-scoped (resetRoomForHost) or self-only for guests (performReset) —
// see resetGameSession, the single router both modal paths use.
async function resetGlobalGame() {
    try {
        await authReady;
        invalidatePendingLeaderboardSaves();
        // Behind the leaderboard write queue so a queued save can neither
        // resurrect a doc mid-delete nor run before the clear finishes.
        const resetWrite = leaderboardWriteQueue.then(async () => {
            const querySnapshot = await getDocs(collection(db, 'leaderboard'));
            await Promise.all(querySnapshot.docs.map((d) => deleteDoc(d.ref)));
        });
        leaderboardWriteQueue = resetWrite.catch((err) => {
            console.error('Error resetting global leaderboard: ', err);
            return undefined;
        });
        await resetWrite;
        // Saves assembled while the delete was in flight carry the old game
        // and must not recreate what we just cleared.
        invalidatePendingLeaderboardSaves();
    } catch (err) {
        console.error('Error resetting global leaderboard: ', err);
    }
    // Full local reset (fresh farm + game id); the save flow re-adds this
    // player's fresh entry afterwards.
    await performReset();
    hideModal();
}

// Single router for both reset entry points (Confirm + modal title).
// Host in a room => that room's board and everyone's farm; global play =>
// the global board; guest in a room => only their own farm/entry.
async function resetGameSession() {
    if (currentRoomCode && isHost) return resetRoomForHost();
    if (!currentRoomCode) return resetGlobalGame();
    return performReset();
}

// Clicking the "Reset Game" title inside the modal follows the same rule as
// Confirm (see resetGameSession). It must never wipe the global board while
// in a room — only host-reset (room) or global play do board-wide clears.
async function resetFromModalTitle(e) {
    if (e) e.preventDefault();
    await resetGameSession();
    hideModal();
}
const resetModalTitle = document.getElementById('modal-title');
if (resetModalTitle) {
    resetModalTitle.addEventListener('click', resetFromModalTitle);
    resetModalTitle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            resetFromModalTitle(e);
        }
    });
}

async function performReset(opts = {}) {
    hideModal();
    try { hideWinModal(); } catch {}
    winCelebrated = false;
    invalidatePendingLeaderboardSaves();
    // Keep this game's chart data before the reset clears it.
    try { archiveCurrentGame(); } catch {}
    // Game Reset also resets the player's leaderboard entry: delete my doc
    // so the old score can't linger (with no username set, no re-save
    // would ever replace it). The normal post-reset save flow re-adds the
    // fresh game afterwards, queued behind this delete.
    
    const baseState = getBaseState();
    // keep room association if host reset signaled (imposterirl style: resetGameForNewRound keeps room_code)
    if (opts.keepRoom && currentRoomCode) {
        // host room code stays, game id will be fresh via createGame()
    }

    // Update the data object
    data = baseState;
    resetHistoryCacheForNewGame();
    manualInterestOverride = null;

    // Reset quantity fields to the base state
    document.querySelector('.qty-hay').textContent = '1';
    document.querySelector('.qty-grain').textContent = '1';
    document.querySelector('.qty-fruit').textContent = '0';
    document.querySelector('.qty-farm').textContent = '0';
    document.querySelector('.qty-cows').textContent = '0';
    document.querySelector('.qty-harvester').textContent = '0';
    document.querySelector('.qty-tractor').textContent = '0';

    data.ranchRidgeBonus = 0;
    data.ranchRidgeSelections = getBaseState().ranchRidgeSelections;

    const ranchRidgeMenu = document.getElementById('ranchRidgeMenu');
    const ranchRidgeButton = document.getElementById('ranchRidgeButton');
    if (ranchRidgeMenu) ranchRidgeMenu.classList.add('hidden');
    if (ranchRidgeButton) ranchRidgeButton.setAttribute('aria-expanded', 'false');

    // Clear transaction fields
    document.querySelectorAll('.cash-transaction, .loan-transaction').forEach(cell => {
        cell.textContent = '';
    });
    try {
        const uid = auth.currentUser?.uid;
        if (uid) {
            leaderboardWriteQueue = leaderboardWriteQueue
                .then(() => deleteDoc(doc(db, 'leaderboard', uid)))
                .catch((err) => { console.error('Error clearing leaderboard entry', err); return undefined; });
        }
    } catch {}

    // Remove all rows except the first one for transactions
    clearTransactionsExceptFirst('cash-transaction');
    clearTransactionsExceptFirst('loan-transaction');

    // Set initial transaction values
    const firstCashCell = document.querySelector('.cash-transaction');
    const firstLoanCell = document.querySelector('.loan-transaction');
    if (firstCashCell) firstCashCell.textContent = '5000';
    if (firstLoanCell) firstLoanCell.textContent = '5000';

    // Note: Game reset should NOT wipe the global leaderboard.
    // After resetting local state, the normal net worth save flow will update only this player's entry.
    
    // Save the reset state to localStorage
    localStorage.setItem('farmingGameData', JSON.stringify(baseState));

    // Update totals and other calculations
    updateTotals(); // Updates all totals
    calculateNet();
    updatePlayerYearLine();
    // Repopulate the roll table
    populateRollTable();
    recordHistoryPoint(getCurrentTotalWorthFromDOM() || 0);
    startGameClock();
}

async function resetForRoomStart() {
    // On direct URL joins, wait until persisted per-device data has loaded
    // before replacing it with the identical fresh-game baseline.
    if (document.readyState === 'loading') {
        await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    }
    await performReset({ keepRoom: true });
}


// --- Ledger edit mode: fix a past entry amount or its memo --------------
// Notes never touch math; amount edits re-run updateTotals() and keep the
// cash-floor and debt-cap invariants, so calculations (and the leaderboard
// net worth derived from them) stay consistent. The ledger itself never
// leaves the device. Edits are corrections, not actions: no undo journal.
let ledgerEditSide = null; // null | 'cash' | 'loan' — each side edits on its own
function setLedgerEditSide(side) {
    const prev = ledgerEditSide;
    ledgerEditSide = side === 'cash' || side === 'loan' ? side : null;
    for (const s of ['cash', 'loan']) {
        const btn = document.getElementById(s === 'cash' ? 'editCashBtn' : 'editLoanBtn');
        if (!btn) continue;
        const on = ledgerEditSide === s;
        btn.setAttribute('aria-pressed', String(on));
        btn.classList.toggle('is-on', on);
        btn.textContent = on ? '✔ Done' : '✏️ Edit';
    }
    const table = document.getElementById('financialTable');
    if (table) {
        table.classList.toggle('editing-ledger', !!ledgerEditSide);
        if (ledgerEditSide) table.dataset.editingSide = ledgerEditSide;
        else delete table.dataset.editingSide;
    }
    if (!ledgerEditSide && document.activeElement?.blur) {
        try { document.activeElement.blur(); } catch {}
    }
    if (prev !== ledgerEditSide) {
        undoToast(ledgerEditSide ? `Editing ${ledgerEditSide} entries — tap an amount or note` : 'Done editing');
    }
}
function ledgerSideOf(cell) {
    return cell.classList.contains('cash-note') || cell.classList.contains('cash-transaction') ? 'cash' : 'loan';
}
// Position of a rendered cell within its side's list is its ledger index:
// render order always matches data order (newest first, max 10 shown).
function ledgerCellIndex(cell, cls) {
    return Array.from(document.querySelectorAll(`#financialTable .${cls}`)).indexOf(cell);
}
function armLedgerCell(cell) {
    cell.contentEditable = 'true';
    cell.spellcheck = false;
    cell.dataset.orig = cell.textContent;
    try { cell.focus(); document.getSelection()?.selectAllChildren(cell); } catch {}
}
function paintLedgerCell(cell, entry) {
    if (cell.classList.contains('cash-note') || cell.classList.contains('loan-note')) {
        const note = txNote(entry);
        cell.textContent = note;
        if (note) cell.title = note;
        else cell.removeAttribute('title');
    } else {
        const amount = txAmount(entry);
        cell.textContent = Number.isFinite(amount) ? numberWithCommasAndDecimals(amount) : '';
    }
}
function commitLedgerCell(cell, revert) {
    const isNote = cell.classList.contains('cash-note') || cell.classList.contains('loan-note');
    const side = cell.classList.contains('cash-note') || cell.classList.contains('cash-transaction') ? 'cash' : 'loan';
    const cls = isNote ? `${side}-note` : `${side}-transaction`;
    const i = ledgerCellIndex(cell, cls);
    const entry = data.transactions?.[side]?.[i];
    cell.contentEditable = 'false';
    if (!entry || typeof entry !== 'object') { paintLedgerCell(cell, entry); return; }
    if (revert) { paintLedgerCell(cell, entry); return; }
    if (isNote) {
        entry.note = (cell.textContent || '').trim().slice(0, 60);
        saveQuantitiesToLocalStorage();
        paintLedgerCell(cell, entry);
        return;
    }
    const n = parseTransactionValue(cell.textContent);
    if (!Number.isFinite(n)) {
        undoToast("Couldn't read that as a number — entry unchanged.");
        paintLedgerCell(cell, entry);
        return;
    }
    const old = txAmount(entry);
    if (n !== old) {
        const diff = n - old;
        if (side === 'cash' && getCurrentCashTotal() + diff < 0) {
            undoToast('That would push cash below $0 — entry unchanged.');
            paintLedgerCell(cell, entry);
            return;
        }
        if (side === 'loan') {
            const t = getCurrentLoanTotal() + diff;
            if (t < 0 || t > debtCap()) {
                undoToast('That breaks the loan bounds ($0 to the debt cap) — entry unchanged.');
                paintLedgerCell(cell, entry);
                return;
            }
        }
        entry.v = String(n);
        updateTotals();
        saveQuantitiesToLocalStorage();
    }
    paintLedgerCell(cell, entry);
}
const LEDGER_EDIT_SELECTOR = '.cash-transaction, .loan-transaction, .cash-note, .loan-note';
document.querySelectorAll('.edit-btn[data-side]').forEach((btn) => {
    btn.addEventListener('click', () => {
        const side = btn.dataset.side;
        setLedgerEditSide(ledgerEditSide === side ? null : side);
    });
});
document.getElementById('financialTable')?.addEventListener('click', (e) => {
    if (!ledgerEditSide) return;
    const cell = e.target.closest?.(LEDGER_EDIT_SELECTOR);
    if (!cell || cell.isContentEditable) return;
    // Only the side whose Edit button is on responds — each side edits alone.
    if (ledgerSideOf(cell) !== ledgerEditSide) return;
    armLedgerCell(cell);
});
document.getElementById('financialTable')?.addEventListener('keydown', (e) => {
    const cell = e.target.closest?.(LEDGER_EDIT_SELECTOR);
    if (!cell || !cell.isContentEditable) return;
    if (e.key === 'Enter') { e.preventDefault(); cell.blur(); }
    else if (e.key === 'Escape') { cell.dataset.revert = '1'; cell.blur(); }
});
document.getElementById('financialTable')?.addEventListener('focusout', (e) => {
    const cell = e.target.closest?.(LEDGER_EDIT_SELECTOR);
    if (!cell || !cell.isContentEditable) return;
    const revert = cell.dataset.revert === '1';
    delete cell.dataset.revert;
    delete cell.dataset.orig;
    commitLedgerCell(cell, revert);
});
function clearTransactionsExceptFirst(transactionClass) {
    const table = document.getElementById('financialTable'); // Use the correct ID for your table
    // Avoid relying on the CSS :has() selector (not supported in all browsers).
    const rows = Array.from(table.rows).filter(row => row.querySelector(`.${transactionClass}`));
    
    // Remove all rows except the first one with transaction class
    const noteClass = transactionClass.includes('cash') ? 'cash-note' : 'loan-note';
    rows.forEach((row, index) => {
        if (index > 0) {
            row.remove();
        } else {
            // Clear the content of the first row's cells
            const cells = row.querySelectorAll(`.${transactionClass}, .${noteClass}`);
            cells.forEach(cell => {
                cell.textContent = '';
                // Transaction cells are no longer editable
            });
        }
    });
}


document.querySelectorAll('.editable').forEach(cell => {
    cell.addEventListener('input', saveQuantitiesToLocalStorage);
});

// Load data when the document is fully loaded
document.addEventListener('DOMContentLoaded', loadFromLocalStorage);


const editableUsernameEl = document.getElementById('editableUsername');
if (editableUsernameEl && editableUsernameEl.dataset.usernameHandlersBound !== '1') {
        editableUsernameEl.dataset.usernameHandlersBound = '1';

        editableUsernameEl.addEventListener('focus', function() {
                const defaultText = 'Enter name';
                if (this.innerText === defaultText) {
                        window.getSelection().selectAllChildren(this);
                }
        });

        editableUsernameEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                        e.preventDefault();
                        editableUsernameEl.blur();
                        commitUsernameEdit();
                }
        });

        editableUsernameEl.addEventListener('blur', commitUsernameEdit);
}

window.addEventListener('DOMContentLoaded', (event) => {
    // Ensure transaction cells are not editable
    document.querySelectorAll('.cash-transaction, .loan-transaction').forEach(cell => {
        cell.contentEditable = 'false';
    });
    
    // Attach event listeners to quantity cells
    const qtyCells = document.querySelectorAll('#spreadsheet .editable');
    qtyCells.forEach(cell => {
        cell.addEventListener('input', calculateNet);
    });
    document.querySelectorAll('#spreadsheet .editable').forEach(cell => {
        cell.addEventListener('input', calculateNet);
        cell.addEventListener('input', populateRollTable);
    });

    calculateNet(); // Initial calculation on page load
    updatePlayerYearLine();
    updateUpgradedRidgesDisplay();
    wireManualInterestCell();
    // Build stamp: game version + script URL token so "which version am I
    // running" is always answerable on-device (stale-cache diagnosis).
    // Bump GAME_VERSION with each player-facing release. Must match
    // SW_VERSION in sw.js so the service worker cache turns over in lockstep.
    const GAME_VERSION = '4.0';
    try {
        const src = Array.from(document.querySelectorAll('script[src*="scripts.js"]')).map(s => s.src).join(' ');
        const token = (src.match(/scripts\.js\?v=([0-9a-z]+)/) || [])[1] || 'dev';
        const stamp = document.getElementById('buildStamp');
        if (stamp) stamp.textContent = `v${GAME_VERSION} · build ${token}`;
    } catch {}
    makeEditableCellsExitOnEnter();
    const cashUndoCell = document.getElementById('cashUndoCell');
    if (cashUndoCell) {
        cashUndoCell.addEventListener('click', undoLastAction);
    }    const loanUndoCell = document.getElementById('loanUndoCell');
    if (loanUndoCell) {
        loanUndoCell.addEventListener('click', undoLastAction);
    }
    const cashInput = document.getElementById('cashInput');
    if (cashInput) {
        const quickTxButtons = document.querySelectorAll('[data-quick-transaction-value]');
        quickTxButtons.forEach((btn) => {
            btn.addEventListener('click', () => {
                const rawValue = btn.getAttribute('data-quick-transaction-value');
                if (!rawValue) return;
                // Quick buttons carry their own sign: prefix explicit '+' so
                // the −/+ segment can't flip a positive quick entry negative
                // (a typed/pasted sign always wins over the segment).
                cashInput.value = rawValue.startsWith('-') ? rawValue : '+' + rawValue;
                handleTransaction('cashInput', 'cash-transaction', 'cash-total');
                // Confirm the quick amount landed (the ledger row is easy to miss).
                const n = Math.abs(Number(rawValue) || 0);
                undoToast(`${rawValue.startsWith('-') ? '−' : '+'}$${n.toLocaleString()} added to cash`);
            });
        });
        document.getElementById('christmasBtn')?.addEventListener('click', () => {
            performChristmas();
            try { cashInput.blur(); } catch {}
        });
        document.getElementById('christmasZeroBtn')?.addEventListener('click', () => {
            performChristmas(0);
            try { cashInput.blur(); } catch {}
        });

        // Make roll table payout buttons clickable to add as cash transactions.
        // Use event delegation so it keeps working even if buttons are created later.
        const rollTable = document.querySelector('.roll-table');        if (rollTable && rollTable.dataset.rollClickBound !== '1') {
            rollTable.dataset.rollClickBound = '1';
            rollTable.addEventListener('click', (e) => {
                let btn = e.target;
                
                // Check if the clicked element is a button or inside a button
                if (btn.tagName !== 'BUTTON') {
                    btn = btn.closest('button.roll-cell-button');
                }
                
                if (!btn || !btn.classList.contains('roll-cell-button')) {
                    return;
                }

                const text = (btn.dataset.amount || btn.textContent || '').trim();
                if (!text) return;

                const numericText = text.replace(/,/g, '');
                const value = parseFloat(numericText);
                if (!Number.isFinite(value)) {
                    console.warn('Roll button value not finite', { text, numericText });
                    return;
                }

                // Sandbox preview blocks confirm(), so just add automatically.
                const rollCashBefore = ledgerLen('cash');
                const tapRow = btn.closest('tr');
                const tapAsset = (tapRow?.cells[0]?.textContent || '').split(' ')[0] || 'Crop';
                const tapRoll = btn.closest('td')?.cellIndex || '?';
                // The payout's RELATIVE standing in this deal: best face =>
                // 1.0, worst => 0.0. Shuffled tables pay the same six
                // numbers in a new order each deal, so only the relative
                // position is comparable across deals and rooms. Fixed
                // tables (ascending base) make this identical to face/6.
                let dealRank = null;
                try {
                    const rowBtns = tapRow ? [...tapRow.querySelectorAll('button.roll-cell-button')] : [];
                    const vals = rowBtns.map(b => parseFloat(String(b.dataset.amount || '').replace(/,/g, ''))).filter(Number.isFinite);
                    const uniq = [...new Set(vals)].sort((a, b) => a - b);
                    if (uniq.length > 1 && Number.isFinite(value)) dealRank = uniq.indexOf(value) / (uniq.length - 1);
                    else if (uniq.length === 1) dealRank = 0.5;
                } catch { dealRank = null; }
                // Real-dice players never press the digital dice — tapping the
                // payout is their roll record. Digital dice already marked the
                // column, so only log when no roll is currently marked. Either
                // way, attach the deal-relative rank from the tapped row.
                const tapRollNum = parseInt(tapRoll, 10);
                const tableEl = document.querySelector('.roll-table');
                const markedRoll = parseInt(tableEl?.dataset.lastRoll || '', 10);
                let payoutRollId = lastRollId;
                try {
                    if (!(markedRoll >= 1 && markedRoll <= 6) && tapRollNum >= 1 && tapRollNum <= 6) {
                        recordRollPendingRank = dealRank;
                        setRollColumn(tapRollNum, dealRank);
                        payoutRollId = lastRollId;
                    } else if (Number.isFinite(dealRank)) {
                        const entry = rollLog.find(r => Number(r && r.id) === Number(lastRollId));
                        if (entry) {
                            entry.rank = Math.min(1, Math.max(0, dealRank));
                            if (typeof data === 'object' && data) data.rolls = rollLog;
                        }
                    }
                } catch {}
                addCashTransactionValue(value, `${tapAsset} roll ${tapRoll}`);
                pushUndoAction({
                    label: `Roll payout $${value.toLocaleString()}`,
                    cash: ledgerLen('cash') - rollCashBefore,
                    loan: 0,
                    rollId: payoutRollId
                });
                // Show exactly what was taken, and keep the deal on screen: the
                // numbers stay collectable until a new roll is marked, so the
                // table can never disagree with the cash that came in.
                try { revealRollAmount(btn); } catch {}
                // A tap-double covers exactly one roll: clear the ½×/2× tap
                // states now that this payout has been taken, so nobody
                // carries a multiplier into the next turn by accident.
                try {
                    let clearedTap = false;
                    document.querySelectorAll('.roll-table tr:not(:first-child) td:first-child').forEach((td) => {
                        if ((td.getAttribute('data-state') || '0') !== '0') {
                            td.setAttribute('data-state', '0');
                            updateAssetDisplay(td, 0);
                            clearedTap = true;
                        }
                    });
                    if (clearedTap) syncDoubleToggles();
                } catch {}
                // Re-deal immediately on collect: every roll shows a fresh
                // table, and the display is ALWAYS the values you collected
                // from is no longer true — the next deal is. The opex gate
                // opens on top of it.
                try {
                    reshuffleRollTables();
                    revealRollAmount(btn);
                } catch {}
                try {
                    undoToast(`+$${value.toLocaleString()} ${tapAsset} · roll ${tapRoll} collected`);
                } catch {}
                // Mandatory stop: one operating bill per roll, due before the
                // next one can be marked. No payout-side de-reveal happens
                // until the expense is handled.
                try { showOpexGate(tapRoll, { asset: tapAsset, amount: value }); } catch {}

            });
        }

        cashInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                handleTransaction('cashInput', 'cash-transaction', 'cash-total');
                cashInput.blur();
                e.preventDefault();
            }
        });
        cashInput.addEventListener('blur', () => {
            if (cashInput.value.trim() !== '') {
                handleTransaction('cashInput', 'cash-transaction', 'cash-total');
            }
        });
    }

    const loanInput = document.getElementById('loanInput');
    if (loanInput) {
        loanInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                handleTransaction('loanInput', 'loan-transaction', 'loan-total');
                loanInput.blur();
                e.preventDefault();
            }
        });
        loanInput.addEventListener('blur', () => {
            if (loanInput.value.trim() !== '') {
                handleTransaction('loanInput', 'loan-transaction', 'loan-total');
            }
        });
    }
    // Phone keypads have no minus key and the inputs are digits-only, so
    // each field gets a big −/+ segment that decides the entry's sign.
    // A sign typed or pasted into the text itself always wins (see
    // handleTransaction); quick buttons carry their own sign the same way.
    document.querySelectorAll('.sign-seg').forEach((seg) => {
        const input = document.getElementById(seg.getAttribute('data-target'));
        const paint = () => {
            const sign = seg.dataset.sign === '-' ? '-' : '+';
            seg.dataset.sign = sign;
            seg.querySelectorAll('button[data-sign]').forEach((b) => {
                b.setAttribute('aria-pressed', String(b.dataset.sign === sign));
            });
            if (input) input.classList.toggle('signed-neg', sign === '-');
        };
        seg.querySelectorAll('button[data-sign]').forEach((b) => {
            b.addEventListener('click', () => {
                seg.dataset.sign = b.dataset.sign;
                paint();
                if (input) input.focus();
            });
        });
        paint();
    });
    // Transaction cells are no longer editable
    // const transactionCells = document.querySelectorAll('.cash-transaction, .loan-transaction');
    // transactionCells.forEach(makeCellEditable);

    const payInterestBtn = document.getElementById('payInterestBtn');
    if (payInterestBtn) {
        payInterestBtn.addEventListener('click', (event) => {
            event.preventDefault();
            // Ensure all data is in sync
            updateTotals();

            const interest = getCurrentInterestValue();
            if (!(interest > 0)) {
                // A pinned $0 is a real state with an exit: paying clears it
                // and resumes auto. Otherwise say exactly why it is $0.
                if (manualInterestOverride != null) {
                    manualInterestOverride = null;
                    updateInterest();
                    updateActionButtonStates();
                    sayStatus(`Custom interest cleared — auto interest $${getCurrentInterestValue().toLocaleString()} (loan $${getCurrentLoanTotal().toLocaleString()} × ${roomEcon().interestPct}%).`);
                } else {
                    sayStatus(`No interest due — loan $${getCurrentLoanTotal().toLocaleString()} × ${roomEcon().interestPct}% = $0. Host sets Interest % in Room Settings.`);
                }
                return;
            }

            const currentCash = getCurrentCashTotal();
            if (currentCash < interest) {
                sayStatus(`Short $${(interest - currentCash).toLocaleString()} for interest — cash $${currentCash.toLocaleString()} vs $${interest.toLocaleString()} due. Use Borrow.`);
                updateActionButtonStates();
                return;
            }

            // Pay the interest
            const interestCashBefore = ledgerLen('cash');
            addCashTransactionValue(-interest, 'Pay interest');
            // A typed-in amount is spent — snap back to auto calc.
            manualInterestOverride = null;
            updateInterest();
            pushUndoAction({
                label: `Pay interest $${interest.toLocaleString()}`,
                cash: ledgerLen('cash') - interestCashBefore,
                loan: 0
            });
            
            // Update button states after payment
            updateActionButtonStates();
        });
    }

    // Borrow-for-expense button (shown instead of Pay Interest when cash is
    // short: borrows the penalty loan covering the interest, then pays it).
    document.getElementById('borrowInterestBtn')?.addEventListener('click', (event) => {
        event.preventDefault();
        updateTotals();
        const interest = getCurrentInterestValue();
        const loan = expenseLoanAmount(interest);
        if (!(interest > 0)) {
            if (manualInterestOverride != null) {
                manualInterestOverride = null;
                updateInterest();
                updateActionButtonStates();
                sayStatus(`Custom interest cleared — auto interest $${getCurrentInterestValue().toLocaleString()} (loan $${getCurrentLoanTotal().toLocaleString()} × ${roomEcon().interestPct}%).`);
            } else {
                sayStatus(`No interest due — loan $${getCurrentLoanTotal().toLocaleString()} × ${roomEcon().interestPct}% = $0. Host sets Interest % in Room Settings.`);
            }
            return;
        }
        if (getCurrentLoanTotal() + loan > debtCap()) {
            sayStatus(`Debt cap $${debtCap().toLocaleString()} blocks the $${loan.toLocaleString()} loan — pay down debt or ask the host to raise the cap.`);
            updateActionButtonStates();
            return;
        }
        if (borrowForExpense(interest, 'Pay interest')) {
            // Borrowed+p paid — snap back to auto calc on the new loan total.
            manualInterestOverride = null;
            updateTotals();
        }
    });

    // Add event listeners for quantity +/- buttons
    document.querySelectorAll('.qty-btn').forEach(button => {
        button.addEventListener('click', function() {
            const targetClass = this.getAttribute('data-target');
            const qtyCell = document.querySelector(`.${targetClass}`);
            if (qtyCell) {
                let currentQty = parseInt(qtyCell.textContent) || 0;
                if (this.classList.contains('qty-plus')) {
                    currentQty++;
                } else if (this.classList.contains('qty-minus')) {
                    // Ranch cows stop at the ridge-bonus floor (bonus cows
                    // aren't sellable/steppable stock); everything else at 0.
                    const floor = targetClass === 'qty-cows' ? ranchBonusFloor() : 0;
                    currentQty = Math.max(floor, currentQty - 1);
                }
                qtyCell.textContent = currentQty;
                calculateNet();
                populateRollTable();
                // The row you just changed stops being a secret: reveal its
                // payouts so the ± actually shows up on the roll table.
                try { refreshRollReveal(targetClass); } catch {}
                saveQuantitiesToLocalStorage();
            }
        });
    });

    // Add event listeners for roll table asset taps
    const rollTable = document.querySelector('.roll-table');
    const assetTds = rollTable.querySelectorAll('tr:not(:first-child) td:first-child');
    assetTds.forEach(td => {
        // Doubling lives on the name, not a separate control: say so, and say
        // it lasts one roll, so nobody assumes it sticks around.
        td.title = 'Tap to cycle ½× → normal → 2× for the next payout only';
        td.setAttribute('role', 'button');
        td.addEventListener('click', () => {
            const asset = td.textContent.split(' ')[0];
            let state = parseInt(td.getAttribute('data-state') || 0);
            if (asset === 'Hay') {
                state = (state + 1) % 3; // 0, 1, 2 — only Hay keeps a ×2 tap state
            } else {
                state = (state + 1) % 2; // Corn doubles via its own row, never by tapping Grain
            }
            td.setAttribute('data-state', state);
            updateAssetDisplay(td, state);
            populateRollTable();
            syncDoubleToggles();
        });
    });

    // Toggle circles above the roll table. Hay ×2 is its own multiplier,
    // independent of tapping the Hay name — toggle (×2) times table tap
    // (×2) stacks to ×4. Corn ×2 adds its own Corn row (doubled corn
    // payouts) right under the Grain row instead of doubling all grain —
    // corn is only part of grain.
    // The Corn row uses the grain quantity and the same harvester bonus as
    // grain; tapping Grain itself never doubles (0/1 only, like Fruit/Cows).
    let cornDoubled = false;
    // Persist the ×2 toggles per device so a reload (including the automatic
    // worker refresh) can't silently uncheck them mid-game. Only the chosen
    // uncheck, Christmas, or the user flipping the box changes these.
    const readDoubleToggle = (key) => {
        try { return localStorage.getItem(key) === '1'; } catch { return false; }
    };
    const saveDoubleToggle = (key, on) => {
        try { localStorage.setItem(key, on ? '1' : '0'); } catch {}
    };
    // Hay toggle lives on the table's dataset (not the Hay tap state) so
    // the top-level populateRollTable can stack it with the tap multiplier.
    function hayToggleOn() {
        return document.querySelector('.roll-table')?.dataset.hayToggle2 === '1';
    }
    function rollAssetState(asset) {
        const td = [...document.querySelectorAll('.roll-table tr:not(:first-child) td:first-child')]
            .find(c => c.textContent.split(' ')[0] === asset);
        return { td, state: parseInt(td?.getAttribute('data-state') || 0, 10) };
    }
    function syncDoubleToggles() {
        const paint = (btnId, on) => {
            const box = document.getElementById(btnId);
            if (!box) return;
            box.checked = !!on;
            box.closest('.dbl-check')?.classList.toggle('is-on', !!on);
        };
        paint('dblHayBtn', hayToggleOn());
        paint('dblCornBtn', cornDoubled);
    }
    function setHayDoubled(on) {
        const table = document.querySelector('.roll-table');
        if (!table) return;
        table.dataset.hayToggle2 = on ? '1' : '0';
        saveDoubleToggle('fgDblHay', !!on);
        const { td, state } = rollAssetState('Hay');
        if (td) updateAssetDisplay(td, state);
        populateRollTable();
        syncDoubleToggles();
    }
    function setCornDoubled(on) {
        cornDoubled = !!on;
        saveDoubleToggle('fgDblCorn', cornDoubled);
        ensureCornRow();
        populateRollTable();
        syncDoubleToggles();
    }
    // The Corn row lives right under Grain and is rebuilt on demand — never
    // tappable (the tap handler list is captured at load, before it exists).
    function ensureCornRow() {
        const table = document.querySelector('.roll-table');
        let row = table?.querySelector('tr[data-corn-row]');
        if (!cornDoubled) {
            if (row) row.remove();
            return;
        }
        if (!table) return;
        if (!row) {
            row = document.createElement('tr');
            row.setAttribute('data-corn-row', '1');
            const nameTd = document.createElement('td');
            nameTd.textContent = 'Corn';
            row.appendChild(nameTd);
            for (let i = 0; i < 6; i++) {
                const td = document.createElement('td');
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'roll-cell-button';
                btn.textContent = '0';
                td.appendChild(btn);
                row.appendChild(td);
            }
            const grainRow = rollAssetState('Grain').td?.closest('tr');
            if (grainRow && grainRow.nextSibling) grainRow.parentNode.insertBefore(row, grainRow.nextSibling);
            else table.appendChild(row);
        }
    }
    // Derive state FROM the checkbox: flipping our own copy could drift out of
    // sync with the DOM (double change events) and appear to uncheck itself.
    document.getElementById('dblHayBtn')?.addEventListener('change', (e) => setHayDoubled(!!e.target.checked));
    document.getElementById('dblCornBtn')?.addEventListener('change', (e) => setCornDoubled(!!e.target.checked));
    // Uncle Burt is a modal-level discount toggle, not a separate purchase:
    // ticking it reprices the modal to Burt's deal and the normal slider +
    // Confirm flow (including its gating) finances it. Unticking restores
    // the modal quote.
    document.getElementById('uncleBurtBox')?.addEventListener('change', () => {
        try { refreshBurtDeal(); } catch {}
        try { validateBuyConfirm(); } catch {}
    });
    // Restore persisted toggles before the first table paint.
    cornDoubled = readDoubleToggle('fgDblCorn');
    const rollTableEl = document.querySelector('.roll-table');
    if (rollTableEl) rollTableEl.dataset.hayToggle2 = readDoubleToggle('fgDblHay') ? '1' : '0';
    ensureCornRow();
    populateRollTable();
    syncDoubleToggles();

    function updateAssetDisplay(td, state) {
        const asset = td.textContent.split(' ')[0]; // Get base asset name
        // Hay's effective multiplier stacks the toggle with the tap state,
        // so the cell names the real payout (toggle × tap-×2 = ×4).
        if (asset === 'Hay') {
            const tap = state === 1 ? 0.5 : state === 2 ? 2 : 1;
            const eff = tap * (hayToggleOn() ? 2 : 1);
            if (eff === 1) {
                td.textContent = asset;
                td.style.color = '';
                td.style.backgroundColor = '';
            } else if (eff === 0.5) {
                td.textContent = asset + ' x1/2';
                td.style.color = 'red';
                td.style.backgroundColor = '';
            } else {
                td.textContent = asset + ' x' + eff;
                td.style.color = 'green';
                td.style.backgroundColor = '';
            }
            return;
        }
        if (state === 0) {
            td.textContent = asset;
            td.style.color = '';
            td.style.backgroundColor = '';
        } else if (state === 1) {
            td.textContent = asset + ' x1/2';
            td.style.color = 'red';
            td.style.backgroundColor = '';
        } else if (state === 2 && (asset === 'Hay' || asset === 'Grain')) {
            td.textContent = asset + ' x2';
            td.style.color = 'green';
            td.style.backgroundColor = '';
        }
    }

    // Add event listeners for buy buttons
    document.querySelectorAll('.buy-btn[data-asset]').forEach(button => {
        button.addEventListener('click', function() {
            const asset = this.getAttribute('data-asset');
            const row = this.closest('tr');
            const qtyCell = row.cells[2]; // Qty column
            const costCell = row.cells[3]; // Cost column
            const qtyValueEl = qtyCell.querySelector('span.editable');
            const costRaw = ((costCell.querySelector('.cost-price') || costCell).textContent || '').replace(/,/g, '').trim();
            const cost = parseFloat(costRaw) || 0;
            const totalCost = cost; // Always buy 1
            if (totalCost <= 0) {
                return;
            }

            // Show modal
            showBuyModal(asset, cost, totalCost);
        });
    });

    // --- Uncle Burt card: event card that sells 1 hay for half the ---
    // --- current hay value (live Cost column), rounded to $100. ---
// Uses the same financing rules as the buy modal (down payment >= 20% min,
// rest on the loan, debt-cap gated, one undoable action, qty +1, ledger
// lines carry their own notes so memos never desync from amounts).
// Falls back to half of base ($7,500) when the hay price is unreadable.
function uncleBurtPrice() {
    try {
        const btn = document.querySelector('.buy-btn[data-asset="hay"]');
        const costCell = btn?.closest('tr')?.cells?.[3];
        const text = costCell?.querySelector('.cost-price')?.textContent ?? costCell?.textContent ?? '';
        const live = Math.round(parseFloat(String(text).replace(/,/g, '')) || 0);
        if (live > 0) return Math.max(100, Math.round((live / 2) / 100) * 100);
    } catch {}
    return 7500;
}
function syncBurtInModal() {
    const box = document.getElementById('uncleBurtBox');
    if (!box) return;
    const price = uncleBurtPrice();
    const { feasible } = (typeof burtHayBounds === 'function') ? burtHayBounds() : { down: 0, loan: 0, feasible: false };
    const label = document.querySelector('[data-burt-label]');
    if (label) label.textContent = `Uncle Burt — hay $${price.toLocaleString()}`;
    const wrap = document.getElementById('burtRowWrap');
    if (wrap) wrap.title = feasible
        ? `Event card: Uncle Burt sells 1 hay for half the hay value ($${price.toLocaleString()}) — tick to take his deal with the slider above`
        : `Event card: Uncle Burt sells 1 hay for half the hay value ($${price.toLocaleString()}) — not affordable right now`;
    if (!feasible && box.checked) {
        box.checked = false;
        try { refreshBurtDeal(); } catch {}
    }
    box.disabled = !feasible;
}
function burtHayBounds() {
    updateTotals();
    const price = uncleBurtPrice();
    const downPct = Math.min(100, Math.max(0, Number(roomEcon().downPct) || 0)) / 100;
    const debtRoom = Math.max(0, debtCap() - getCurrentLoanTotal());
    const down = Math.ceil(price * downPct);
    const loan = Math.max(0, price - down);
    const loanOk = loan <= debtRoom;
    // Cash floor + down rule + debt cap From the same helpers the modal uses.
    const cash = getCurrentCashTotal();
    return { down, loan, feasible: loanOk && cash >= down, price };
}
function burtDealOn() {
    try { return !!document.getElementById('uncleBurtBox')?.checked; } catch { return false; }
}
// Swap the modal between the live market quote and Burt's half-price deal.
// The slider, Confirm gating, ledger memos, and undo all run the normal
// flow — only the total (and its memo) changes. Called on checkbox flip,
// modal open, and any repaint that recomputes modal costs.
function refreshBurtDeal() {
    const box = document.getElementById('uncleBurtBox');
    if (!box) return;
    // Burt only exists for hay; a stale tick from a previous hay modal
    // must not discount grain/fruit/cows.
    if (typeof currentAsset !== 'undefined' && currentAsset !== 'hay') box.checked = false;
    if (box.checked) {
        // Single-unit deal: bulk tiers don't apply to Burt's hay.
        try {
            purchaseMult = 1;
            const sel = document.getElementById('purchaseMult');
            if (sel) sel.value = '1';
        } catch {}
        currentBaseCost = uncleBurtPrice();
        document.getElementById('assetInfo').textContent = `Uncle Burt's deal: 1 hay at half price, $${currentBaseCost.toLocaleString()} — financed with the slider like a normal buy.`;
        document.getElementById('totalCost').textContent = currentBaseCost.toLocaleString();
        currentTotalCost = currentBaseCost;
        refreshDownPaymentSlider();
    } else if (typeof updateModalCosts === 'function') {
        updateModalCosts();
    }
}
function buyUncleBurtHay() {
    // Legacy one-tap path: kept for compatibility, but the modal checkbox
    // is the live path now (it reprices through refreshBurtDeal and the
    // normal Confirm flow). Direct calls still work standalone.
    updateTotals();
    const { down, loan, feasible, price } = burtHayBounds();
    if (!feasible) {
        if (getCurrentCashTotal() < down) {
            showCashFloorWarning(down);
            sayStatus(`Uncle Burt hay costs $${price.toLocaleString()} — you need $${down.toLocaleString()} cash down.`);
        } else {
            sayStatus(`Debt cap $${debtCap().toLocaleString()} blocks the $${loan.toLocaleString()} loan leg of Uncle Burt's hay.`);
        }
        updateActionButtonStates();
        return false;
    }
    const hayEls = document.querySelectorAll('.qty-hay');
    const hayCell = hayEls.length ? hayEls[0] : null;
    if (!hayCell) return false;
    const cur = parseInt(hayCell.textContent || '0', 10) || 0;
    const cashBefore = ledgerLen('cash');
    const loanBefore = ledgerLen('loan');
    addCashTransactionValue(-down, `Uncle Burt — hay $${price.toLocaleString()} down`);
    if (loan > 0) addLoanTransactionValue(loan, `Uncle Burt — hay $${price.toLocaleString()} loan`);
    hayCell.textContent = String(cur + 1);
    pushUndoAction({
        label: `Uncle Burt: bought 1 hay for $${price.toLocaleString()} ($${down.toLocaleString()} down + $${loan.toLocaleString()} loan)`,
        cash: ledgerLen('cash') - cashBefore,
        loan: ledgerLen('loan') - loanBefore,
        qty: { targetClass: 'qty-hay', delta: 1 }
    });
    calculateNet();
    populateRollTable();
    saveQuantitiesToLocalStorage();
    updateActionButtonStates();
    try { syncBurtInModal(); } catch {}
    undoToast(`Uncle Burt sold you 1 hay for $${price.toLocaleString()}`);
    return true;
}

    // Modal event listeners
    const buyModal = document.getElementById('buyModal');
    const downPaymentSlider = document.getElementById('downPaymentSlider');
    const confirmBuy = document.getElementById('confirmBuy');
    const cancelBuy = document.getElementById('cancelBuy');

    let currentAsset, currentCost, currentTotalCost, currentQtyValueEl, currentBaseCost;
    let lastDownPaymentPercent = 20; // Remember last setting
    let lastDownPaymentAmount = 0; // Remember last dollar amount
    let minValidDownPayment = 0;

    // Recompute slider bounds from the CURRENT total cost. The range spans
    // what cash plus debt room could cover, but Confirm enforces the down
    // payment out of actual cash — nothing is borrowed inside the buy.
    // Disables Confirm when even maximum debt makes the purchase impossible.
    function refreshDownPaymentSlider() {
        updateTotals();
        const bounds = getBuyBounds(currentTotalCost);

        minValidDownPayment = bounds.min;

        downPaymentSlider.step = 100;
        downPaymentSlider.min = bounds.min;
        downPaymentSlider.max = bounds.max;
        if (!bounds.feasible) {
            // Unreachable minimum: collapse the range; Confirm stays disabled below
            downPaymentSlider.min = downPaymentSlider.max;
        }

        document.getElementById('minDownPayment').textContent = Number(downPaymentSlider.min).toLocaleString();
        document.getElementById('maxDownPayment').textContent = Number(downPaymentSlider.max).toLocaleString();
        const minVal = parseInt(downPaymentSlider.min);
        const maxVal = parseInt(downPaymentSlider.max);
        // Open where no borrowing is needed when possible: cap the
        // remembered amount at what cash covers (but never below the
        // minimum — when min exceeds cash, borrowing is unavoidable and
        // the slider opens at min with the hint explaining why).
        const noBorrowCap = Math.max(bounds.cash, minVal);
        const remembered = Number.isFinite(lastDownPaymentAmount) ? lastDownPaymentAmount : NaN;
        // Clamp the remembered slider position INTO the affordable range so
        // a stale value from a pricier deal can't open above max (which
        // would read as payable until the first drag re-gated Confirm).
        const desired = Number.isFinite(remembered)
            ? Math.min(Math.max(remembered, minVal), maxVal)
            : Math.min(noBorrowCap, maxVal);
        let chosen = Math.min(Math.max(desired, minVal), maxVal);
        chosen = Math.round(chosen / 100) * 100;
        chosen = Math.min(chosen, maxVal); // re-clamp: rounding can overshoot a non-round max
        downPaymentSlider.value = chosen;
        // The range IS the affordability check: [min, max] admits only
        // down payments that keep cash >= $0 and the loan within the cap
        // (min covers the host % plus any amount the debt room can't,
        // max never exceeds what cash + debt room can fund). When nothing
        // is affordable the slider is disabled up front — no draggable
        // dead-end, no post-hoc gating to rely on.
        downPaymentSlider.disabled = !bounds.feasible;

        validateBuyConfirm();
        updateModalAmounts(parseInt(downPaymentSlider.value));
    }

    // Gate Confirm + hint off live bounds AND the CURRENT slider value.
    // Called on open, bulk select, and every drag tick: the range offers
    // positions the player may not cover, so only this says what's payable.
    function validateBuyConfirm() {
        updateTotals();
        const bounds = getBuyBounds(currentTotalCost);
        const currentLoanTotal = getCurrentLoanTotal();
        const chosen = parseInt(downPaymentSlider.value) || 0;
        // No auto-borrowing: the down payment must come out of actual cash.
        const shortfall = Math.max(0, chosen - bounds.cash);
        const loanOk = currentLoanTotal + Math.round(currentTotalCost - chosen) + shortfall <= debtCap();
        const cashCovers = shortfall <= 0;
        setButtonDisabled(confirmBuy, !(bounds.feasible && loanOk && cashCovers));

        const hint = document.getElementById('buyCashHint');
        if (hint) {
            const errorClasses = ['text-red-600'];
            const infoClasses = ['text-yellow-700'];
            if (bounds.feasible && loanOk && cashCovers) {
                hint.classList.add('hidden');
            } else if (cashCovers === false && bounds.feasible && loanOk) {
                hint.textContent = `Down payment needs $${chosen.toLocaleString()} cash — borrow $${shortfall.toLocaleString()} from the Cash section first`;
                hint.classList.remove(...errorClasses);
                hint.classList.add(...infoClasses);
                hint.classList.remove('hidden');
            } else if (!bounds.feasible) {
                hint.textContent = `Not affordable: $${bounds.min.toLocaleString()} down needed, $${bounds.max.toLocaleString()} available`;
                hint.classList.remove(...infoClasses);
                hint.classList.add(...errorClasses);
                hint.classList.remove('hidden');
            } else {
                hint.textContent = `Loan would exceed the $${debtCap().toLocaleString()} debt limit`;
                hint.classList.remove(...infoClasses);
                hint.classList.add(...errorClasses);
                hint.classList.remove('hidden');
            }
        }
        return bounds.feasible && loanOk && cashCovers;
    }

    function showBuyModal(asset, cost, totalCost) {
        currentAsset = asset;
        currentBaseCost = cost; // Base cost
        currentCost = cost;
        currentTotalCost = totalCost;
        // Fresh modal, fresh Burt state: never inherit a tick from the
        // last hay buy (it would silently discount the next one).
        try { document.getElementById('uncleBurtBox').checked = false; } catch {}

        // Find the qty span for this asset
        const qtySpan = document.querySelector(`.qty-${asset}`);
        currentQtyValueEl = qtySpan;

        document.getElementById('modalTitle').textContent = `Buy ${asset.charAt(0).toUpperCase() + asset.slice(1)}`;

        // Bulk tiers: benchmark-unlocked increments off the live board max
        // (any one player crossing a benchmark unlocks it for everyone).
        purchaseMult = 1;
        rebuildBulkSelect(asset);

        // Show ridge select for Ranch Cows
        const ridgeDiv = document.getElementById('ridgeSelectDiv');
        const ridgeSelect = document.getElementById('ridgeSelect');
        if (asset === 'cows') {
            ridgeDiv.classList.remove('hidden');
            ridgeSelect.value = 'ahtanum'; // Default to the first named ridge
        } else {
            ridgeDiv.classList.add('hidden');
        }
        // Price at 1x, then step down from the selected mult until the debt
        // room covers it (probes the already-scaled cost each step so a
        // lower mult is never overcharged).
        stepBulkToFeasible();
        // Uncle Burt only makes sense when the modal is buying hay.
        try {
            const burt = document.getElementById('burtRowWrap');
            if (burt) burt.classList.toggle('hidden', asset !== 'hay');
        } catch {}
        try { syncBurtInModal(); } catch {}
        buyModal.classList.remove('hidden');
    }

    // (Re)build the quantity select for the unlocked tier and hint line.
    function rebuildBulkSelect(asset) {
        const sel = document.getElementById('purchaseMult');
        const hint = document.getElementById('bulkHint');
        const worth = boardMaxNetWorth(marketBoard());
        const cfg = roomDoubles();
        const tier = bulkMult(worth, asset, cfg);
        sel.innerHTML = '';
        for (let m = 1; m <= tier; m++) {
            const opt = document.createElement('option');
            opt.value = String(m);
            opt.textContent = m === 1 ? 'Single (1x)' : `${m}x bulk`;
            sel.appendChild(opt);
        }
        sel.value = '1';
        if (hint) {
            if (tier <= 1) {
                const first = bulkNext(worth, asset, cfg);
                hint.textContent = first
                    ? `Bulk buys unlock at $${first.min.toLocaleString()} net worth (${first.mult}x).`
                    : 'Bulk buys unlock with room net-worth benchmarks.';
            } else {
                const next = bulkNext(worth, asset, cfg);
                hint.textContent = next
                    ? `Unlocked ${tier}x — next: ${next.mult}x at $${next.min.toLocaleString()}.`
                    : `Max bulk unlocked (${tier}x).`;
            }
        }
    }

    // Drop the selected multiplier until cash + debt room covers the
    // already-scaled total. Never raises — only affordability steps down.
    function stepBulkToFeasible() {
        const sel = document.getElementById('purchaseMult');
        updateModalCosts();
        while (purchaseMult > 1 && !getBuyBounds(currentTotalCost).feasible) {
            purchaseMult--;
            if (sel) sel.value = String(purchaseMult);
            updateModalCosts();
        }
    }

    function updateRidgeCost(multiplier = 1) {
        const ridgeSelect = document.getElementById('ridgeSelect');
        const selectedRidge = ridgeSelect.value;
        // Named ridges grant their bonus per unit bought, and are
        // repeat-buyable: each purchase adds more of the same ridge.
        const perUnitBonus = RIDGE_BONUS_BY_KEY[selectedRidge] || 0;
        if (!(perUnitBonus > 0)) return; // unknown selection — price nothing
        // Cost = bonus * 10000 * multiplier, with the rubberband rule applied
        // (it prices everything; seasons/estate leave ridges alone).
        const unitBase = perUnitBonus * 10000;
        const unit = computeMarketPrice(unitBase, 'cows', currentMarketCtx('cows')).price;
        const ridgeCost = unit * multiplier;
        currentCost = ridgeCost;
        currentTotalCost = ridgeCost;
        const ridgeName = ridgeSelect.options[ridgeSelect.selectedIndex]?.text || selectedRidge;
        document.getElementById('assetInfo').textContent = `Buying ${multiplier}x ${ridgeName} at $${unit.toLocaleString()} each.` + marketNote('cows');
        document.getElementById('totalCost').textContent = ridgeCost.toLocaleString();

        refreshDownPaymentSlider();
    }

    // Add event listener for ridge select
    document.getElementById('ridgeSelect').addEventListener('change', () => {
        stepBulkToFeasible();
    });

    // Bulk quantity select: reprice at the chosen mult, stepping down while
    // the debt room can't cover it. Burt's deal is single-unit only —
    // bulk + Burt can't combine, so ticking Burt resets mult to 1x.
    document.getElementById('purchaseMult').addEventListener('change', function() {
        purchaseMult = Math.max(1, parseInt(this.value, 10) || 1);
        if (purchaseMult > 1 && burtDealOn()) {
            try { document.getElementById('uncleBurtBox').checked = false; } catch {}
        }
        stepBulkToFeasible();
    });

    function updateModalCosts() {
        if (currentAsset === 'cows') {
            updateRidgeCost(purchaseMult);
        } else {
            // Burt's deal replaces the market quote: 1 hay at half price.
            // currentBaseCost/currentTotalCost become the deal price so the
            // slider, Confirm gating, and ledger all run the normal flow.
            if (currentAsset === 'hay' && burtDealOn()) {
                currentBaseCost = uncleBurtPrice();
                currentTotalCost = currentBaseCost;
                document.getElementById('assetInfo').textContent = `Uncle Burt's deal: 1 hay at half price, $${currentBaseCost.toLocaleString()} — financed with the slider like a normal buy.`;
                document.getElementById('totalCost').textContent = currentTotalCost.toLocaleString();
                refreshDownPaymentSlider();
                return;
            }
            currentTotalCost = currentBaseCost * purchaseMult;
            document.getElementById('assetInfo').textContent = `Buying ${purchaseMult} ${currentAsset} at $${currentBaseCost.toLocaleString()} each.` + marketNote(currentAsset);
            document.getElementById('totalCost').textContent = currentTotalCost.toLocaleString();

            refreshDownPaymentSlider();
        }
    }

    function updateModalAmounts(downPaymentAmount) {
        const downPayment = downPaymentAmount;
        const loanAmount = Math.round(currentTotalCost - downPayment);
        document.getElementById('downPaymentAmount').textContent = downPayment.toLocaleString();
        document.getElementById('downPaymentSummary').textContent = downPayment.toLocaleString();
        document.getElementById('loanAmount').textContent = loanAmount.toLocaleString();

        // Straight math: the down payment leaves cash, the remainder lands
        // on the loan. A position the player can't cover keeps Confirm off.
        updateTotals();
        const currentCash = getCurrentCashTotal();
        const currentLoan = getCurrentLoanTotal();
        const cashAfter = currentCash - downPayment;
        const loanAfter = currentLoan + loanAmount;
        document.getElementById('cashAfter').textContent = cashAfter.toLocaleString();
        document.getElementById('loanAfter').textContent = loanAfter.toLocaleString();
    }

    downPaymentSlider.addEventListener('input', function() {
        const downPaymentAmount = parseInt(this.value);
        // Re-gate on every tick: a dragged position can exceed cash or the
        // debt room, and only Confirm + hint (never the range) say so.
        updateModalAmounts(downPaymentAmount);
        validateBuyConfirm();
    });

    confirmBuy.addEventListener('click', function() {
        const downPayment = parseInt(downPaymentSlider.value);
        lastDownPaymentAmount = downPayment; // Remember for next time
        const loanAmount = Math.round(currentTotalCost - downPayment);

        // The player must actually pay the down payment: no borrowing it
        // inside the buy. Recompute fresh (room econ may have moved) and
        // refuse with the reason instead of silently covering the gap.
        updateTotals();
        if (!validateBuyConfirm()) {
            sayStatus(`Down payment not covered — needs $${downPayment.toLocaleString()} cash on hand.`);
            return;
        }
        const currentCash = getCurrentCashTotal();
        if (currentCash < downPayment) {
            showCashFloorWarning(downPayment);
            return;
        }
        const currentLoanTotal = getCurrentLoanTotal();

        // Check if the remainder loan fits the debt limit.
        if (currentLoanTotal + loanAmount > debtCap()) {
            return;
        }

        // Validate cows/ridge selection BEFORE moving any money so a failed
        // check can never deduct cash/loan without a purchase.
        let qtyIncrease = 1;
        let ridgeMsg = '';
        let pendingRidgeSelection = null;
        let pendingRidgeCount = 0;

        if (currentAsset === 'cows') {
            const ridgeSelect = document.getElementById('ridgeSelect');
            const selectedRidge = ridgeSelect.value;
            // Ridges are repeat-buyable property: each purchase adds more of
            // the same ridge (and its bonus cows), charged per unit.
            // qtyIncrease is single-unit here; the shared multiplier below
            // scales it for bulk, matching currentTotalCost.
            const perUnitBonus = RIDGE_BONUS_BY_KEY[selectedRidge] || 0;
            if (!(perUnitBonus > 0)) return;
            qtyIncrease = perUnitBonus;
            ridgeMsg = ` (${ridgeSelect.options[ridgeSelect.selectedIndex].text} x${purchaseMult})`;
            pendingRidgeSelection = selectedRidge;
            pendingRidgeCount = purchaseMult;
        }

        qtyIncrease *= purchaseMult;

        // All checks passed — now move the money and apply the purchase.
        // The down payment leaves cash (verified above); the remainder
        // lands on the loan. Net effect matches the Cash/Loan After preview.
        const burt = currentAsset === 'hay' && burtDealOn();
        const buyCashBefore = ledgerLen('cash');
        const buyLoanBefore = ledgerLen('loan');
        // Add cash transaction (negative for payment).
        addCashTransactionValue(-downPayment, burt ? `Uncle Burt — hay $${currentTotalCost.toLocaleString()} down` : `Buy ${qtyIncrease} ${currentAsset}`);
        // Add loan transaction (positive for loan)
        if (loanAmount > 0) addLoanTransactionValue(loanAmount, burt ? `Uncle Burt — hay $${currentTotalCost.toLocaleString()} loan` : `Buy ${qtyIncrease} ${currentAsset} loan`);
        // One undoable action: every ledger leg plus the qty/ridge gains, so
        // undo can never refund the money while keeping the asset.
        pushUndoAction({
            label: burt ? `Uncle Burt: bought 1 hay for $${currentTotalCost.toLocaleString()} ($${downPayment.toLocaleString()} down + $${loanAmount.toLocaleString()} loan)` : `Buy ${qtyIncrease} ${currentAsset}${ridgeMsg} $${currentTotalCost.toLocaleString()}`,
            cash: ledgerLen('cash') - buyCashBefore,
            loan: ledgerLen('loan') - buyLoanBefore,
            qty: { targetClass: `qty-${currentAsset}`, delta: qtyIncrease },
            ridge: pendingRidgeSelection !== null
                ? { key: pendingRidgeSelection, count: pendingRidgeCount }
                : null
        });

        if (pendingRidgeSelection !== null) {
            const counts = normalizeRidgeCounts(data.ranchRidgeSelections);
            counts[pendingRidgeSelection] = (counts[pendingRidgeSelection] || 0) + pendingRidgeCount;
            data.ranchRidgeSelections = counts;
            data.ranchRidgeBonus = getRanchRidgeBonusFromSelections(counts);
        }

        let currentQty = parseInt(currentQtyValueEl.textContent) || 0;
        currentQty += qtyIncrease;
        currentQtyValueEl.textContent = currentQty;

        calculateNet();
        populateRollTable();
        saveQuantitiesToLocalStorage();

        buyModal.classList.add('hidden');
    });

    cancelBuy.addEventListener('click', function() {
        buyModal.classList.add('hidden');
        try { document.getElementById('uncleBurtBox').checked = false; } catch {}
    });

    const ranchRidgeButton = document.getElementById('ranchRidgeButton');
    const ranchRidgeMenu = document.getElementById('ranchRidgeMenu');

    function setRanchRidgeMenuOpen(isOpen) {
        if (!ranchRidgeMenu || !ranchRidgeButton) return;
        ranchRidgeMenu.classList.toggle('hidden', !isOpen);
        ranchRidgeButton.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    }

    if (ranchRidgeButton && ranchRidgeMenu) {
        ranchRidgeButton.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = !ranchRidgeMenu.classList.contains('hidden');
            setRanchRidgeMenuOpen(!isOpen);
        });

        document.addEventListener('click', (e) => {
            if (!ranchRidgeMenu.classList.contains('hidden')) {
                const clickedInside = ranchRidgeMenu.contains(e.target) || ranchRidgeButton.contains(e.target);
                if (!clickedInside) setRanchRidgeMenuOpen(false);
            }
        });
    }

    // NOTE: the ridge menu is display-only (owned counts). Ridge ownership
    // changes exclusively through the buy modal (with payment), so there is
    // intentionally no toggle handler here — the old checkbox handler let
    // anyone grant themselves bonus cows for free.

    // Initial total calculation
    updateTotals();
    // If you have a loanInput similar to cashInput, initialize it here as well.
});
