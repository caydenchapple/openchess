// The playing screen: shared UI for games against the computer and against people online.
import { Chess } from 'chess.js';
import { h, clear, fmtClock, toast, uid } from '../util.js';
import { Board, moveKind } from '../board.js';
import { positions, stepView } from '../history.js';
import { engine, LEVELS } from '../engine.js';
import { net } from '../net.js';
import { get, addGame, save, findGame } from '../store.js';
import { applyResult } from '../rating.js';
import { markBeaten } from '../ladder.js';
import { play } from '../sound.js';
import { teaching } from '../teaching.js';
import { icon } from '../icons.js';
import { avatarEl, paintAvatar, botAvatar } from '../avatars.js';
import { session, saveActive, loadActive, clearActive, TC_LABEL } from '../session.js';

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const ONLINE_KEY = 'openchess.online';
const GLYPH = { p: '♟\uFE0E', n: '♞\uFE0E', b: '♝\uFE0E', r: '♜\uFE0E', q: '♛\uFE0E' }; // \uFE0E: draw as text, never as a colour emoji

function materialDiff(fen) {
  const d = { w: 0, b: 0 }; const caps = { w: [], b: [] };
  const have = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
  for (const ch of fen.split(' ')[0]) {
    const k = ch.toLowerCase();
    if (!VALUE[k]) continue;
    const c = ch === k ? 'b' : 'w';
    have[c][k]++; d[c] += VALUE[k];
  }
  const start = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  for (const c of ['w', 'b']) {
    const o = c === 'w' ? 'b' : 'w';
    for (const k of ['q', 'r', 'b', 'n', 'p']) for (let i = have[o][k]; i < start[k]; i++) caps[c].push(GLYPH[k]);
  }
  return { adv: d.w - d.b, caps };
}

export function mount(root) {
  const cfg = session.cfg; session.cfg = null;
  const cleanups = [];
  const dom = {};
  let board; let chess = new Chess();
  let G = null; // game metadata
  let over = false; let busy = false; let thinking = false; let confirming = null;
  let clocks = { w: 0, b: 0 }; let lastTick = performance.now(); let timed = false;
  let hintUsed = false;
  let oppConnected = true; let drawOfferFromOpp = false; let takebackAsk = null; let takebackSent = false;
  let viewPly = null; // null = the live position; otherwise how many half-moves of the game are shown (looking back)
  let moveSans = []; let startedAt = Date.now();

  root.append(h('div', { class: 'card' }, h('span', { class: 'spinner' }), ' Setting up the board…'));

  // ---------- entry ----------
  // the seat is per browser tab (sessionStorage): two tabs can be two different players
  const readOnline = () => { try { return JSON.parse(sessionStorage.getItem(ONLINE_KEY)); } catch { return null; } };
  const clearOnline = () => { try { sessionStorage.removeItem(ONLINE_KEY); } catch { /* ignore */ } };

  (async function init() {
    if (cfg?.mode === 'computer') return startComputer(cfg);
    if (cfg?.mode === 'online') return startOnline(cfg.first, cfg.code);
    const active = loadActive();
    if (cfg?.resume || active) {
      if (active?.mode === 'computer') return startComputer(active.cfg, active);
    }
    const stored = readOnline();
    if (stored?.code && stored?.token) {
      // reload or lost connection: ask the room for our seat back with the token we were given
      const off = net.on('game', (m) => { off(); startOnline(m, stored.code); });
      cleanups.push(off, net.on('error', () => { clearOnline(); net.leave(); location.hash = '#/play'; }), net.on('unavailable', () => { clearOnline(); location.hash = '#/play'; }));
      net.enter(stored.code, { role: 'join', token: stored.token });
      return;
    }
    location.hash = '#/play';
  }());

  // ---------- layout ----------
  function buildLayout() {
    clear(root);
    dom.boardcol = null;
    dom.oppName = h('span', { class: 'name' }); dom.oppRating = h('span', { class: 'rating' }); dom.oppStatus = h('span', { class: 'status' });
    dom.meName = h('span', { class: 'name' }); dom.meRating = h('span', { class: 'rating' });
    dom.oppAv = avatarEl(null, 40); dom.meAv = avatarEl(null, 40);
    dom.oppClock = h('div', { class: 'clock' }); dom.meClock = h('div', { class: 'clock' });
    dom.oppCap = h('div', { class: 'captured' }); dom.meCap = h('div', { class: 'captured' });
    dom.boardEl = h('div', { class: 'boardwrap' });
    dom.status = h('div', { class: 'banner', role: 'status', 'aria-live': 'polite' });
    dom.moves = h('div', { class: 'moves', 'aria-label': 'Moves' });
    dom.nav = h('div', { class: 'movenav', role: 'group', 'aria-label': 'Look back through the moves' },
      ...[['first', 'Start', 'start'], ['prev', 'Previous move', -1], ['next', 'Next move', 1], ['last', 'Back to the live position', 'live']].map(([ic, label, dir]) => h('button', { type: 'button', 'aria-label': label, title: label, onclick: () => stepTo(dir) }, icon(ic))),
      (dom.liveBtn = h('button', { type: 'button', class: 'live-btn', onclick: () => stepTo('live') }, 'Back to live')));
    dom.controls = h('div', { class: 'controls' });
    dom.result = h('div', { class: 'stack' });
    root.append(h('div', { class: 'game' },
      (dom.boardcol = h('div', { class: 'boardcol' },
        h('div', { class: 'pbar' }, h('div', { class: 'pl' }, dom.oppAv, h('div', {}, h('div', { class: 'who' }, dom.oppName, dom.oppRating, dom.oppStatus), dom.oppCap)), dom.oppClock),
        dom.boardEl,
        h('div', { class: 'pbar' }, h('div', { class: 'pl' }, dom.meAv, h('div', {}, h('div', { class: 'who' }, dom.meName, dom.meRating), dom.meCap)), dom.meClock))),
      h('div', { class: 'side stack' },
        h('div', { class: 'card' }, dom.status, dom.controls, h('div', { style: { marginTop: '.8rem' } }, dom.nav, dom.moves)),
        dom.result)));
    dom.side = root.querySelector('.side');
    dom.side.insertBefore(teaching.card.el, dom.result); // inside the side panel, below the buttons, so fading never moves them
    window.scrollTo(0, 0);
    teaching.card.show();
    cleanups.push(() => { teaching.card.hide(); document.body.append(teaching.card.el); });
  }

  function setupBoard(orientation, fen) {
    board = new Board(dom.boardEl, { orientation, onMove: onUserMove });
    board.onPremoveChange = () => renderStatus();
    if (fen) board.setPosition(fen);
    cleanups.push(() => board.destroy());
  }

  const onFs = () => renderControls();
  document.addEventListener('fullscreenchange', onFs);
  cleanups.push(() => { document.removeEventListener('fullscreenchange', onFs); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); });

  // ---------- clocks ----------
  function clockStarted() { return G?.ephemeral || chess.history().length >= 2; }

  const tickTimer = setInterval(() => {
    const now = performance.now(); const dt = now - lastTick; lastTick = now;
    if (!timed || over || !clockStarted()) { renderClocks(); return; }
    clocks[chess.turn()] = Math.max(0, clocks[chess.turn()] - dt);
    if (G.mode === 'computer' && clocks[chess.turn()] <= 0) {
      finish(chess.turn() === 'w' ? '0-1' : '1-0', 'timeout');
    }
    renderClocks();
  }, 100);
  cleanups.push(() => clearInterval(tickTimer));

  function renderClocks() {
    if (!G) return;
    const me = G.color; const opp = me === 'w' ? 'b' : 'w';
    for (const [el, c] of [[dom.meClock, me], [dom.oppClock, opp]]) {
      el.style.display = timed ? '' : 'none';
      el.textContent = timed ? fmtClock(clocks[c]) : '';
      const running = timed && !over && clockStarted() && chess.turn() === c;
      el.classList.toggle('active', running);
      el.classList.toggle('low', timed && !over && clocks[c] < 20_000 && clocks[c] > 0 && running);
    }
  }

  // ---------- computer games ----------
  async function startComputer(c, resumeData) {
    const level = LEVELS.find((l) => l.id === c.levelId) ?? LEVELS[3];
    if (c.reviewPosition) chess = new Chess(c.reviewPosition);
    G = {
      mode: 'computer', color: c.color, level, time: c.time, inc: c.inc,
      me: { name: get().player.name, rating: get().ratings.computer.r },
      opp: { name: level.group === 'legend' || level.group === 'famous' ? level.name : `Computer · ${level.name}`, rating: level.elo },
      id: uid(10), ephemeral: !!c.ephemeral, reviewGameId: c.reviewGameId,
      startFen: c.reviewPosition || undefined,
    };
    timed = c.time > 0;
    clocks = timed ? { w: c.time * 60_000, b: c.time * 60_000 } : { w: 0, b: 0 };
    buildLayout();
    setupBoard(G.color, c.reviewPosition ? chess.fen() : undefined);
    if (resumeData) {
      hintUsed = !!resumeData.hintUsed;
      try { chess.loadPgn(resumeData.pgn); } catch { chess = new Chess(); }
      moveSans = chess.history();
      if (resumeData.clocks) clocks = resumeData.clocks;
      board.setPosition(chess.fen());
      const h1 = chess.history({ verbose: true }).at(-1);
      if (h1) board.setPosition(chess.fen(), { lastMove: [h1.from, h1.to] });
      G.id = resumeData.id ?? G.id;
    }
    setHeaders();
    dom.status.textContent = 'Loading engine…';
    try { await engine.boot(); await engine.newGame(); } catch (e) {
      dom.status.textContent = 'The chess engine failed to load. Check your connection and reload.'; console.error(e); return;
    }
    renderAll();
    if (!resumeData) play('start');
    afterMove();
  }

  async function engineTurn() {
    if (over || G.mode !== 'computer' || chess.turn() === G.color) return;
    thinking = true; renderStatus();
    const fen = chess.fen();
    const legal = chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''));
    const started = performance.now();
    let uci;
    try { uci = await engine.playMove(fen, G.level, chess.history()); } catch (e) { console.error(e); }
    // feel natural: don't answer instantly at low levels
    const minDelay = G.level.id <= 5 ? 450 : 250;
    const wait = minDelay - (performance.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    thinking = false;
    if (over || chess.fen() !== fen) return; // game ended or was taken back meanwhile
    if (!uci || !legal.includes(uci)) uci = legal[Math.floor(Math.random() * legal.length)];
    commit({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }, 'engine');
  }

  // ---------- online games ----------
  function startOnline(m, code) {
    const color = m.color;
    G = {
      mode: 'online', color, id: m.gameId, token: m.token, time: m.time, inc: m.inc,
      me: { name: color === 'w' ? m.white.name : m.black.name, rating: color === 'w' ? m.white.rating : m.black.rating },
      opp: color === 'w' ? m.black : m.white,
      pgnHeaders: { White: m.white.name, Black: m.black.name },
    };
    try { sessionStorage.setItem(ONLINE_KEY, JSON.stringify({ code, gameId: m.gameId, token: m.token })); } catch { /* ignore */ }
    timed = true;
    clocks = { w: m.clocks.w, b: m.clocks.b };
    chess = new Chess();
    for (const san of m.moves) chess.move(san);
    moveSans = chess.history();
    buildLayout();
    setupBoard(color);
    const last = chess.history({ verbose: true }).at(-1);
    board.setPosition(chess.fen(), { lastMove: last ? [last.from, last.to] : null });
    setHeaders();
    lastTick = performance.now();
    renderAll();

    cleanups.push(
      net.on('move', (msg) => {
        if (msg.ply <= chess.history().length) { clocks = { ...msg.clocks }; return; }
        clocks = { ...msg.clocks };
        commit({ from: msg.from, to: msg.to, promotion: msg.san.includes('=') ? msg.san.split('=')[1][0].toLowerCase() : undefined }, 'remote');
      }),
      net.on('over', (msg) => { clocks = { ...msg.clocks }; finish(msg.result, msg.reason, msg.pgn); }),
      net.on('draw_offer', () => { drawOfferFromOpp = true; renderControls(); toast('Your opponent offers a draw'); }),
      net.on('draw_declined', () => toast('Draw declined')),
      net.on('opp_status', (s) => { oppConnected = s.connected; renderOppStatus(); }),
      net.on('game', (s) => { // we reconnected: take the server's word for the position
        clocks = { ...s.clocks }; chess = new Chess(); for (const san of s.moves) chess.move(san);
        moveSans = chess.history(); viewPly = null; board.cancelPremove(); takebackAsk = null; takebackSent = !!(s.takeback && s.takeback.by === G.color);
        if (s.takeback && s.takeback.by !== G.color) takebackAsk = { plies: 1 };
        const l = chess.history({ verbose: true }).at(-1);
        board.setPosition(chess.fen(), { lastMove: l ? [l.from, l.to] : null });
        if (s.status === 'over') finish(s.result, s.reason, s.pgn);
        else { renderAll(); afterMove(true); }
      }),
      net.on('takeback_request', (r) => { takebackAsk = r; renderControls(); play('check'); }),
      net.on('takeback_cancelled', () => { takebackAsk = null; renderControls(); }),
      net.on('takeback_declined', (r) => { takebackSent = false; renderControls(); toast(r.reason || 'Takeback declined'); }),
      net.on('takeback', (msg) => { // both players agreed: the position goes back
        takebackAsk = null; takebackSent = false; confirming = null; viewPly = null; board.cancelPremove();
        chess = new Chess(); for (const san of msg.moves) chess.move(san);
        moveSans = chess.history(); clocks = { ...msg.clocks };
        const l = chess.history({ verbose: true }).at(-1);
        board.setArrows([]); board.setPosition(chess.fen(), { lastMove: l ? [l.from, l.to] : null });
        toast(msg.by === G.color ? 'Takeback accepted' : 'You allowed the takeback');
        renderAll(); afterMove(true);
      }),
      net.on('error', (e) => toast(e.message)),
    );
    afterMove(true);
  }

  // ---------- moves ----------
  function onUserMove(m) {
    if (over || chess.turn() !== G.color) { board.setPosition(chess.fen()); return; }
    teaching.card.used('move');
    if (G.mode === 'online') {
      net.send({ t: 'move', ...m });
    }
    commit(m, 'me');
  }

  /** Apply a move to local state/board. `who`: me | engine | remote */
  function commit(m, who) {
    let mv;
    try { mv = chess.move(m); } catch { board.setPosition(chess.fen()); return; }
    board.setArrows([]); // a hint arrow is only good for the position it was drawn on
    moveSans.push(mv.san);
    const kind = moveKind(mv, chess);
    if (viewPly === null) {
      // the piece slides to its square; for the opponent's move the knock is heard as it lands
      board.setPosition(chess.fen(), { lastMove: [mv.from, mv.to] });
      if (who === 'me') play(kind); else setTimeout(() => play(kind), 200);
    } else play(kind); // you are looking at an earlier position: the live board waits for you
    if (G.mode === 'computer' && timed && (G.ephemeral || chess.history().length > 2)) {
      clocks[mv.color] += G.inc * 1000;
    }
    drawOfferFromOpp = false; confirming = null;
    renderAll();
    if (G.mode === 'computer') persist();
    if (G.mode === 'computer') afterMove();
    else afterMove(true);
  }

  function afterMove(online = false) {
    if (over) return;
    if (!online) {
      if (chess.isCheckmate()) return finish(chess.turn() === 'w' ? '0-1' : '1-0', 'checkmate');
      if (chess.isStalemate()) return finish('1/2-1/2', 'stalemate');
      if (chess.isInsufficientMaterial()) return finish('1/2-1/2', 'insufficient material');
      if (chess.isThreefoldRepetition()) return finish('1/2-1/2', 'threefold repetition');
      if (chess.isDrawByFiftyMoves()) return finish('1/2-1/2', 'fifty-move rule');
    }
    // your pieces stay touchable on the opponent's turn: a move you make then is a premove, played the moment it is legal
    board.setInteractive(viewPly === null ? G.color : null);
    renderStatus();
    if (viewPly === null && chess.turn() === G.color && board.hasPremove) setTimeout(() => { if (!over && viewPly === null && chess.turn() === G.color) board.firePremove(); }, 80);
    if (G.mode === 'computer' && chess.turn() !== G.color) engineTurn();
  }

  function persist() {
    if (over || G.mode !== 'computer' || G.ephemeral) return;
    saveActive({ mode: 'computer', cfg: { mode: 'computer', levelId: G.level.id, color: G.color, time: G.time, inc: G.inc }, pgn: chess.pgn(), clocks, hintUsed, id: G.id });
  }

  function setHeaders() { /* PGN headers are set at finish() */ }

  // ---------- finishing ----------
  function finish(result, reason, serverPgn) {
    if (over) return;
    over = true; thinking = false;
    teaching.card.hide();
    board.cancelPremove();
    board.setInteractive(null);
    if (!G.ephemeral) clearActive();
    if (G.mode === 'online') { clearOnline(); net.leave(); }
    play('end');
    const aborted = reason === 'aborted';
    const outcome = result === '1/2-1/2' ? 'draw' : (result === '1-0') === (G.color === 'w') ? 'win' : 'loss';

    const pgn = serverPgn ?? (G.ephemeral ? null : buildPgn(result));
    let record = null; let unlockedNow = null;
    if (!G.ephemeral && !aborted && chess.history().length >= 2) {
      const pool = get().ratings[G.mode === 'online' ? 'online' : 'computer'];
      const tooShort = reason === 'resignation' && chess.history().length < 6; // a quick resign is not a real game
      const rated = !(G.mode === 'computer' && hintUsed) && !tooShort;
      let change = null;
      if (rated) change = applyResult(pool, G.opp.rating, outcome === 'win' ? 1 : outcome === 'draw' ? 0.5 : 0, { human: G.mode === 'online' });
      if (rated && G.mode === 'computer' && outcome === 'win' && G.level) unlockedNow = markBeaten(G.level.id);
      record = {
        id: G.id, t: Date.now(), mode: G.mode, color: G.color, playerName: G.me.name,
        opponent: { name: G.opp.name, rating: G.opp.rating, level: G.level?.id ?? null },
        result, reason, outcome, pgn, time: G.time, inc: G.inc, rated, plies: chess.history().length,
        rating: change ? { ...change, pool: G.mode === 'online' ? 'online' : 'computer' } : null,
        priorRating: G.me.rating, review: null,
      };
      if (!findGame(record.id)) addGame(record); else save();
    }
    renderAll();
    renderResult(record, outcome, aborted, reason, unlockedNow);
  }

  function buildPgn(result) {
    const c = new Chess();
    const [w, b] = G.color === 'w' ? [G.me, G.opp] : [G.opp, G.me];
    c.setHeader('Event', 'OpenChess game');
    c.setHeader('Date', new Date(startedAt).toISOString().slice(0, 10).replaceAll('-', '.'));
    c.setHeader('White', w.name); c.setHeader('Black', b.name);
    c.setHeader('WhiteElo', String(w.rating)); c.setHeader('BlackElo', String(b.rating));
    c.setHeader('Result', result);
    if (G.time) c.setHeader('TimeControl', `${G.time * 60}+${G.inc}`);
    for (const san of chess.history()) c.move(san);
    return c.pgn();
  }

  // ---------- rendering ----------
  function renderAll() {
    dom.meName.textContent = G.me.name;
    paintAvatar(dom.meAv, get().player.avatar, G.me.name);
    dom.meRating.textContent = `(${G.me.rating})`;
    dom.oppName.textContent = G.opp.name;
    paintAvatar(dom.oppAv, G.mode === 'computer' ? botAvatar(G.level) : { kind: 'initial' }, G.opp.name);
    dom.oppRating.textContent = `(${G.opp.rating})`;
    const { adv, caps } = materialDiff(chess.fen());
    const meAdv = G.color === 'w' ? adv : -adv;
    dom.meCap.textContent = caps[G.color].join('') + (meAdv > 0 ? `  +${meAdv}` : '');
    const oc = G.color === 'w' ? 'b' : 'w';
    dom.oppCap.textContent = caps[oc].join('') + (meAdv < 0 ? `  +${-meAdv}` : '');
    renderMoves(); renderClocks(); renderStatus(); renderControls(); renderOppStatus();
  }

  function renderOppStatus() {
    if (dom.oppStatus) dom.oppStatus.textContent = G?.mode === 'online' && !oppConnected && !over ? 'disconnected — waiting up to 45s' : '';
  }

  function renderMoves() {
    clear(dom.moves);
    const hist = chess.history();
    const shown = viewPly ?? hist.length;
    const cell = (i) => (hist[i] === undefined ? h('span', {}) : h('span', { class: `m click ${i + 1 === shown ? 'cur' : ''}`, onclick: () => stepTo(i + 1), title: 'Look at the position after this move' }, hist[i]));
    for (let i = 0; i < hist.length; i += 2) dom.moves.append(h('span', { class: 'n' }, `${i / 2 + 1}.`), cell(i), cell(i + 1));
    const cur = dom.moves.querySelector('.cur');
    if (cur) dom.moves.scrollTop = cur.offsetTop - dom.moves.clientHeight / 2; else dom.moves.scrollTop = dom.moves.scrollHeight;
    // the little navigator
    const [first, prev, next, last] = dom.nav.querySelectorAll('button:not(.live-btn)');
    first.disabled = prev.disabled = shown <= 0;
    next.disabled = last.disabled = viewPly === null;
    dom.liveBtn.hidden = viewPly === null;
    dom.nav.classList.toggle('behind', viewPly !== null);
  }

  /** Look back (or forward) through the game. `dir`: -1, 1, 'start', 'live' or a number of half-moves. */
  function stepTo(dir) {
    if (!G) return;
    const live = chess.history().length;
    const next = stepView(viewPly, live, dir);
    if (next === viewPly) return;
    const far = Math.abs((next ?? live) - (viewPly ?? live)) > 1;
    viewPly = next;
    board.setArrows([]); board.cancelPremove();
    if (viewPly === null) {
      const l = chess.history({ verbose: true }).at(-1);
      board.setPosition(chess.fen(), { lastMove: l ? [l.from, l.to] : null, animate: !far });
      board.setInteractive(over ? null : G.color);
      if (!over && chess.turn() === G.color && board.hasPremove) board.firePremove();
    } else {
      const p = positions(chess.history(), startFen())[viewPly];
      board.setInteractive(null);
      board.setPosition(p.fen, { lastMove: p.from ? [p.from, p.to] : null, animate: !far });
    }
    play('move');
    renderMoves(); renderStatus();
  }
  const startFen = () => G?.startFen;

  // ← → ↑ ↓ and Home/End look back through the moves
  const onKey = (e) => {
    if (e.target.matches?.('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.thow-backdrop:not([hidden])')) return;
    const k = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 'start', ArrowDown: 'live', Home: 'start', End: 'live' }[e.key];
    if (k === undefined) return;
    e.preventDefault(); stepTo(k);
  };
  window.addEventListener('keydown', onKey);
  cleanups.push(() => window.removeEventListener('keydown', onKey));

  function renderStatus() {
    if (!G || over) return;
    const mine = chess.turn() === G.color;
    let t;
    if (G.mode === 'computer' && thinking) t = `${G.opp.name} is thinking…`;
    else if (!G.ephemeral && chess.history().length === 0 && mine) t = G.time ? 'Your move — the clock starts after Black replies.' : 'Your move. Good luck!';
    else t = mine ? 'Your move' : G.mode === 'online' ? "Opponent's move" : `${G.opp.name} to move`;
    if (chess.inCheck()) t += ' — check!';
    if (viewPly !== null) t = `Looking back at ${viewPly === 0 ? 'the starting position' : `move ${Math.ceil(viewPly / 2)}`} — press End or "Back to live" to return.`;
    else if (board?.hasPremove) t += ' · premove set (click anywhere else to cancel)';
    dom.status.textContent = t;
    if (mine && chess.inCheck()) teaching.tips.once('check', 'You are in check: move the king, block the attack, or capture the attacker.');
    if (G.time && chess.history().length === 0 && mine && G.color === 'w') teaching.tips.once('clock', 'Your clock starts after Black replies to your first move.');
  }

  function armConfirm(key, fn) {
    return () => {
      if (confirming === key) { confirming = null; fn(); } else {
        confirming = key; renderControls();
        setTimeout(() => { if (confirming === key) { confirming = null; renderControls(); } }, 5000);
      }
    };
  }

  function renderControls() {
    if (!G) return;
    clear(dom.controls);
    if (over) return;
    const plies = chess.history().length;
    dom.controls.append(h('button', { onclick: () => { board.flip(); dom.boardcol.classList.toggle('flipped'); } }, icon('flip'), ' Flip'));
    if (document.fullscreenEnabled) {
      const fs = h('button', { title: 'Use the whole screen', onclick: () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {}); } }, icon(document.fullscreenElement ? 'exitfull' : 'full'), document.fullscreenElement ? ' Exit full screen' : ' Full screen');
      dom.controls.append(fs);
    }
    if (G.mode === 'computer') {
      dom.controls.append(
        h('button', { disabled: plies < (G.color === 'w' ? 2 : 3) || chess.turn() !== G.color, onclick: takeback, title: 'Undo your last move (makes the game unrated)' }, icon('undo'), ' Take back'),
        h('button', { disabled: chess.turn() !== G.color || thinking, onclick: hint, title: 'Show a good move (makes the game unrated)' }, icon('bulb'), ' Hint'));
    }
    if (G.mode === 'online') {
      const mine = chess.history().filter((_, i) => (i % 2 === 0) === (G.color === 'w')).length;
      dom.controls.append(h('button', { disabled: !mine || takebackSent, title: 'Your opponent has to agree', onclick: () => { takebackSent = true; net.send({ t: 'takeback', action: 'request' }); renderControls(); } }, icon('undo'), takebackSent ? ' Waiting for an answer…' : ' Ask to take back'));
      if (plies >= 2) {
        if (drawOfferFromOpp) {
          dom.controls.append(h('button', { class: 'primary', onclick: () => { net.send({ t: 'draw', action: 'accept' }); } }, 'Accept draw'),
            h('button', { onclick: () => { drawOfferFromOpp = false; net.send({ t: 'draw', action: 'decline' }); renderControls(); } }, 'Decline'));
        } else {
          dom.controls.append(h('button', { onclick: () => { net.send({ t: 'draw', action: 'offer' }); toast('Draw offered'); } }, icon('equals'), ' Offer draw'));
        }
      }
      if (takebackAsk) {
        dom.controls.append(h('div', { class: 'banner ask', role: 'alert' },
          h('b', {}, 'Your opponent wants to take back their move.'),
          h('div', { class: 'controls' },
            h('button', { class: 'primary', onclick: () => { net.send({ t: 'takeback', action: 'accept' }); takebackAsk = null; renderControls(); } }, 'Allow it'),
            h('button', { onclick: () => { net.send({ t: 'takeback', action: 'decline' }); takebackAsk = null; renderControls(); } }, 'No'))));
      }
    }
    if (G.mode === 'computer') dom.controls.append(h('p', { class: 'small muted ctrl-note' }, 'Hint and Take back make the game unrated.'));
    const resignLabel = G.mode === 'online' && plies < 2 ? 'Abort' : 'Resign';
    dom.controls.append(h('button', { class: 'danger', onclick: armConfirm('resign', doResign) }, icon('flag'), confirming === 'resign' ? (plies >= 6 ? 'Resign? Counts as a loss' : `Confirm ${resignLabel.toLowerCase()}?`) : ` ${resignLabel}`));
  }

  function doResign() {
    if (G.mode === 'online') { net.send({ t: 'resign' }); return; }
    if (!G.ephemeral && chess.history().length < 2) {
      over = true; clearActive();
      toast('Game cancelled — nothing was lost.');
      location.hash = '#/play';
      return;
    }
    finish(G.color === 'w' ? '0-1' : '1-0', 'resignation');
  }

  function takeback() {
    if (thinking) return;
    const n = chess.turn() === G.color ? 2 : 1;
    for (let i = 0; i < n; i++) chess.undo();
    moveSans = chess.history(); hintUsed = true; viewPly = null; board.cancelPremove(); // unrated from now on
    const l = chess.history({ verbose: true }).at(-1);
    board.setArrows([]);
    board.setPosition(chess.fen(), { lastMove: l ? [l.from, l.to] : null });
    toast('Takeback used — this game will be unrated.');
    renderAll(); afterMove(); persist();
  }

  async function hint() {
    teaching.card.used('hint');
    hintUsed = true;
    toast('Hint used — this game will be unrated.');
    const { best } = await engine.search(chess.fen(), { depth: 12, movetime: 1500 });
    if (best && !over) {
      board.setArrows([{ from: best.slice(0, 2), to: best.slice(2, 4), brush: 'green' }]);
      const hm = chess.moves({ verbose: true }).find((x) => x.from === best.slice(0, 2) && x.to === best.slice(2, 4));
      if (hm) toast(`Hint: try ${hm.san} (the green arrow)`);
    }
    persist();
  }

  function renderResult(record, outcome, aborted, reason, unlockedNow = null) {
    clear(dom.controls);
    const title = aborted ? 'Game aborted' : outcome === 'win' ? 'You won!' : outcome === 'loss' ? 'You lost' : 'Draw';
    const why = reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : '';
    dom.status.textContent = `${title} — ${why}`;
    const box = h('div', { class: `card banner ${outcome === 'win' ? 'good' : outcome === 'loss' ? 'bad' : ''}` },
      h('div', { class: 'result-title' }, title), h('p', { class: 'muted' }, why));
    if (record?.rating) {
      const d = record.rating.delta;
      box.append(h('p', {}, `Rating: ${record.rating.before} → `, h('b', {}, String(record.rating.after)), ' ',
        h('span', { class: `delta ${d >= 0 ? 'up' : 'down'}` }, `(${d >= 0 ? '+' : ''}${d})`),
        h('span', { class: 'muted small' }, record.rating.pool === 'online' ? ' (your online rating)' : ' (your rating against the computer)')));
      if (record.rating.titleAfter && record.rating.titleAfter !== record.rating.titleBefore && d > 0) box.append(h('p', { class: 'banner good' }, icon('trophy'), ` You are now a ${record.rating.titleAfter}`));
    }
    if (unlockedNow) box.append(h('p', { class: 'banner good' }, icon('trophy'), ` New opponent unlocked: ${unlockedNow.name} (${unlockedNow.elo})`));
    if (record?.rating) { /* shown above */ } else if (record && !record.rated) box.append(h('p', { class: 'muted' }, record.plies < 6 ? 'Too short to count for your rating.' : 'Unrated (hint or takeback used).'));
    const actions = h('div', { class: 'controls' });
    if (record) {
      actions.append(h('a', { class: 'btn primary big', href: `#/review/${record.id}` }, icon('cap'), ' Review my game'));
    }
    if (G.ephemeral) actions.append(h('a', { class: 'btn', href: `#/review/${G.reviewGameId}` }, 'Back to review'));
    actions.append(
      h('a', { class: 'btn', href: '#/play' }, 'New game'),
      G.mode === 'computer' && !G.ephemeral && h('button', { onclick: () => { session.cfg = { mode: 'computer', levelId: G.level.id, color: G.color === 'w' ? 'b' : 'w', time: G.time, inc: G.inc }; window.dispatchEvent(new Event('hashchange')); } }, 'Rematch (swap colours)'));
    box.append(actions);
    if (record) box.append(h('p', { class: 'small muted' }, 'The review shows accuracy, mistakes, an estimated performance rating and lessons — all computed right in your browser.'));
    clear(dom.result); dom.result.append(box);
    if (record && get().settings.autoReview) location.hash = `#/review/${record.id}`;
  }

  return () => { cleanups.forEach((f) => { try { f(); } catch { /* ignore */ } }); engine.stop(); };
}
