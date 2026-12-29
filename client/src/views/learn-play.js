import { Chess } from 'chess.js';
import { h, clear, toast } from '../util.js';
import { Board, moveKind } from '../board.js';
import { buildReview, winPct } from '../analysis-core.js';
import { detectOpening } from '../openings.js';
import { moveNote } from '../notes.js';
import { badgeSvg, BADGED, CLS } from '../cls.js';
import { engine, LEVELS } from '../engine.js';
import { icon } from '../icons.js';
import { get } from '../store.js';
import { play } from '../sound.js';

const COLORS = [
  ['random', 'Random side'],
  ['w', 'White'],
  ['b', 'Black'],
];

export function mount(root, params = []) {
  let disposed = false;
  let board;
  let delay;
  let chess;
  let userColor;
  let level;
  let busy = false;
  let ended = false;
  let viewPly = null;
  let statusText = '';
  let gameToken = 0;
  let hintUci = null;
  let fens = [];
  let moves = [];
  let evals = [];
  let review = null;
  const dom = {};
  const onFullscreenChange = () => renderControls();
  document.addEventListener('fullscreenchange', onFullscreenChange);

  const levelParam = Number(params[0]);
  const selectedLevel = LEVELS.find((item) => item.id === levelParam);
  const selectedColor = COLORS.some(([color]) => color === params[1]) ? params[1] : null;
  if (selectedLevel && selectedColor) start(selectedLevel, selectedColor);
  else setup();

  function setup() {
    gameToken++;
    clearTimeout(delay);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    board?.destroy();
    board = null;
    clear(root);
    const currentRating = get().ratings.computer.r;
    const defaultLevel = LEVELS.reduce((best, item) =>
      Math.abs(item.elo - currentRating) < Math.abs(best.elo - currentRating) ? item : best, LEVELS[0]);
    const levelSelect = h('select', { 'aria-label': 'Bot rating' },
      [...LEVELS].sort((a, b) => a.elo - b.elo).map((item) =>
        h('option', { value: String(item.id), selected: item.id === defaultLevel.id }, `${item.name} · ${item.elo}`)));
    const colorSelect = h('select', { 'aria-label': 'Choose your side' },
      COLORS.map(([value, label]) => h('option', { value }, label)));
    root.append(
      h('div', { class: 'row between learn-play-head' },
        h('div', {}, h('h1', {}, 'Play & learn'), h('p', { class: 'muted' }, 'Play against a bot and review every move as you go.')),
        h('a', { class: 'btn', href: '#/learn' }, 'Back to Learn')),
      h('section', { class: 'card setup learn-play-setup' },
        h('h2', {}, 'Set up your game'),
        h('p', { class: 'muted' }, 'Choose a bot rating and your side. The game and its move-by-move feedback stay in this session; nothing is saved to your history or rating.'),
        h('div', { class: 'fields' },
          h('div', { class: 'field' }, h('label', { for: 'learn-play-level' }, 'Bot rating'), levelSelect),
          h('div', { class: 'field' }, h('label', { for: 'learn-play-side' }, 'Your side'), colorSelect)),
        h('button', { class: 'primary big', onclick: () => start(LEVELS.find((item) => item.id === Number(levelSelect.value)), colorSelect.value) }, icon('play'), ' Start game')));
    levelSelect.id = 'learn-play-level';
    colorSelect.id = 'learn-play-side';
  }

  function start(chosenLevel, chosenColor) {
    if (!chosenLevel) { setup(); return; }
    clearTimeout(delay);
    const token = ++gameToken;
    board?.destroy();
    level = chosenLevel;
    userColor = chosenColor === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : chosenColor;
    chess = new Chess();
    fens = [chess.fen()];
    moves = [];
    evals = [];
    review = null;
    hintUci = null;
    viewPly = null;
    ended = false;
    busy = true;
    statusText = 'Loading the chess engine…';
    buildLayout();
    board = new Board(dom.board, { orientation: userColor, onMove: onUserMove });
    board.setInteractive(null);
    refresh();
    void begin(token);
  }

  function buildLayout() {
    clear(root);
    dom.board = h('div', { class: 'boardwrap' });
    dom.evalW = h('div', { class: 'w' });
    const evalBar = h('div', { class: 'evalbar', 'aria-hidden': 'true' }, dom.evalW);
    const evalWrap = h('div', { class: 'evalbar-wrap' }, evalBar, dom.board);
    dom.status = h('div', { class: 'banner', role: 'status', 'aria-live': 'polite' });
    dom.controls = h('div', { class: 'controls' });
    dom.info = h('div', { class: 'card stack learn-play-feedback' });
    dom.moves = h('div', { class: 'moves learn-play-moves', 'aria-label': 'Moves' });
    dom.prev = h('button', { type: 'button', 'aria-label': 'Previous move', onclick: () => step(-1) }, '◀');
    dom.next = h('button', { type: 'button', 'aria-label': 'Next move', onclick: () => step(1) }, '▶');
    dom.live = h('button', { type: 'button', class: 'live-btn', onclick: () => showPosition(moves.length) }, 'Back to live');
    const nav = h('div', { class: 'movenav', role: 'group', 'aria-label': 'Look back through the moves' }, dom.prev, dom.next, dom.live);
    root.append(
      h('div', { class: 'row between learn-play-head' },
        h('div', {}, h('h1', {}, 'Play & learn'), h('p', { class: 'muted' }, `${level.name} · ${level.elo} rating · playing ${userColor === 'w' ? 'White' : 'Black'}`)),
        h('div', { class: 'row' }, h('a', { class: 'btn', href: '#/learn' }, 'Back to Learn'), h('button', { class: 'btn', onclick: setup }, 'New game'))),
      h('div', { class: 'game learn-play-game' },
        h('div', { class: 'boardcol' }, evalWrap),
        h('div', { class: 'side stack' },
          h('div', { class: 'card stack' }, dom.controls, dom.status, dom.info, nav, h('h2', {}, 'Moves'), dom.moves))));
    renderControls();
  }

  async function begin(token) {
    try {
      await engine.boot();
      await engine.newGame();
      if (disposed || token !== gameToken) return;
      const initialEval = await evaluate(chess.fen());
      if (disposed || token !== gameToken) return;
      evals.push(initialEval);
      review = null;
      busy = false;
      statusText = chess.turn() === userColor ? 'Your turn.' : 'The bot is thinking…';
      play('start');
      refresh();
      if (chess.turn() !== userColor) scheduleBot();
    } catch (error) {
      if (!disposed && token === gameToken) showEngineError(error);
    }
  }

  async function evaluate(fen) {
    const position = new Chess(fen);
    if (position.isCheckmate()) {
      return { cp: position.turn() === 'w' ? -10000 : 10000, mate: 0, best: null, pv: [], depth: 0, alt: null };
    }
    if (position.isGameOver()) return { cp: 0, mate: null, best: null, pv: [], depth: 0, alt: null };
    const { lines } = await engine.search(fen, { depth: 12, movetime: 1800, multipv: 2 });
    const top = lines[0];
    if (!top) throw new Error('Stockfish returned no analysis for this position.');
    const second = lines[1];
    return {
      cp: top.cp, mate: top.mate, best: top.pv[0] ?? null, pv: top.pv, depth: top.depth,
      alt: second ? { cp: second.cp, best: second.pv[0] ?? null } : null,
    };
  }

  function createReview() {
    review = buildReview({
      fens, moves, evals, playerColor: userColor,
      priorRating: { w: level.elo, b: level.elo },
    });
  }

  async function onUserMove(move) {
    if (busy || ended || viewPly !== null || chess.turn() !== userColor) return;
    await playMove(move, gameToken, 'me');
  }

  async function playMove(move, token, who) {
    busy = true;
    statusText = 'Reading the move…';
    viewPly = null;
    try {
      const beforeFen = chess.fen();
      const played = chess.move(move);
      if (board.fen !== beforeFen) board.setPosition(beforeFen);
      hintUci = null;
      board.applyMove(played);
      const sound = moveKind(played, chess);
      if (who === 'me') play(sound);
      else setTimeout(() => play(sound), 200);
      moves.push(played);
      fens.push(chess.fen());
      refresh();
      const afterEval = await evaluate(chess.fen());
      if (disposed || token !== gameToken) return;
      evals.push(afterEval);
      createReview();
      ended = chess.isGameOver();
      busy = false;
      statusText = ended ? resultText() : chess.turn() === userColor ? 'Your turn.' : 'The bot is thinking…';
      refresh();
      if (!ended && chess.turn() !== userColor) scheduleBot(token);
    } catch (error) {
      if (!disposed && token === gameToken) showEngineError(error);
    }
  }

  function scheduleBot(token = gameToken) {
    clearTimeout(delay);
    delay = setTimeout(() => { if (!disposed && token === gameToken) void botMove(token); }, 650);
  }

  async function botMove(token) {
    if (busy || ended || chess.turn() === userColor) return;
    busy = true;
    statusText = 'The bot is thinking…';
    refresh();
    try {
      const beforeFen = chess.fen();
      const uci = await engine.playMove(beforeFen, level, chess.history());
      if (disposed || token !== gameToken) return;
      const legal = chess.moves({ verbose: true }).some((item) =>
        item.from + item.to + (item.promotion ?? '') === uci);
      if (!legal) throw new Error('The bot returned an illegal move.');
      await playMove({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }, token, 'engine');
    } catch (error) {
      if (!disposed && token === gameToken) showEngineError(error);
    }
  }

  function resultText() {
    if (chess.isCheckmate()) return `${chess.turn() === 'w' ? 'Black' : 'White'} wins by checkmate.`;
    if (chess.isStalemate()) return 'Draw by stalemate.';
    if (chess.isThreefoldRepetition()) return 'Draw by threefold repetition.';
    if (chess.isInsufficientMaterial()) return 'Draw by insufficient material.';
    return 'Game over.';
  }

  function showEngineError(error) {
    busy = true;
    statusText = 'Move analysis stopped.';
    refresh();
    clear(dom.info);
    dom.info.append(h('b', {}, 'Could not analyse this move'), h('p', { class: 'small muted' }, String(error?.message ?? error)));
  }

  function step(direction) {
    const current = viewPly ?? moves.length;
    showPosition(Math.max(0, Math.min(moves.length, current + direction)));
  }

  function showPosition(ply) {
    const next = ply === moves.length ? null : ply;
    if (next === viewPly) return;
    viewPly = next;
    refresh();
    play('move');
  }

  function refresh() {
    if (!board) return;
    const at = viewPly ?? moves.length;
    const move = at ? moves[at - 1] : null;
    const ply = at ? review?.plies[at - 1] : null;
    const isLive = viewPly === null;
    const fen = fens[at];
    if (board.fen !== fen) board.setPosition(fen, { lastMove: move ? [move.from, move.to] : null });
    const score = evals[Math.min(at, evals.length - 1)]?.cp ?? 0;
    dom.evalW.style.height = `${winPct(score)}%`;
    board.setArrows(
      isLive && hintUci ? [{ from: hintUci.slice(0, 2), to: hintUci.slice(2, 4), brush: 'green' }] : [],
      ply && BADGED.includes(ply.cls) ? [{ square: ply.uci.slice(2, 4), svg: badgeSvg(ply.cls) }] : [],
    );
    board.setInteractive(isLive && !busy && !ended && chess.turn() === userColor ? userColor : null);
    dom.status.textContent = statusText;
    dom.prev.disabled = at === 0;
    dom.next.disabled = at >= moves.length;
    dom.live.hidden = isLive;
    renderControls();
    renderInfo(ply, at);
    renderMoves(at);
  }

  function renderControls() {
    if (!dom.controls) return;
    clear(dom.controls);
    dom.controls.append(
      h('button', { type: 'button', onclick: () => board?.flip() }, icon('flip'), ' Flip'));
    if (document.fullscreenEnabled) {
      const full = !!document.fullscreenElement;
      dom.controls.append(h('button', {
        type: 'button', title: full ? 'Exit full screen' : 'Use the whole screen',
        onclick: () => {
          const action = document.fullscreenElement
            ? document.exitFullscreen()
            : document.documentElement.requestFullscreen();
          action?.catch((error) => toast(`Could not change fullscreen: ${error.message}`));
        },
      }, icon(full ? 'exitfull' : 'full'), full ? ' Exit full screen' : ' Full screen'));
    }
    const liveTurn = viewPly === null && !busy && !ended && chess?.turn() === userColor;
    const minimumPlies = userColor === 'w' ? 2 : 3;
    dom.controls.append(
      h('button', {
        type: 'button', disabled: !liveTurn || moves.length < minimumPlies,
        title: 'Undo your last move and the bot reply',
        onclick: takeBack,
      }, icon('undo'), ' Take back'),
      h('button', {
        type: 'button', disabled: !liveTurn,
        title: 'Show a good move',
        onclick: hint,
      }, icon('bulb'), ' Hint'));
  }

  function takeBack() {
    if (busy || ended || viewPly !== null || chess.turn() !== userColor) return;
    const count = 2;
    if (moves.length < count) return;
    for (let i = 0; i < count; i++) chess.undo();
    moves.splice(-count);
    fens.splice(-count);
    evals.splice(-count);
    hintUci = null;
    viewPly = null;
    review = moves.length ? buildReview({
      fens, moves, evals, playerColor: userColor,
      priorRating: { w: level.elo, b: level.elo },
    }) : null;
    statusText = 'Takeback used. Your turn.';
    board.setPosition(chess.fen(), { lastMove: moves.length ? [moves.at(-1).from, moves.at(-1).to] : null });
    refresh();
  }

  async function hint() {
    if (busy || ended || viewPly !== null || chess.turn() !== userColor) return;
    const token = gameToken;
    const fen = chess.fen();
    busy = true;
    hintUci = null;
    statusText = 'Finding a hint…';
    refresh();
    try {
      const { best } = await engine.search(fen, { depth: 12, movetime: 1500 });
      if (disposed || token !== gameToken) return;
      if (fen !== chess.fen() || !best) throw new Error('No hint is available for this position.');
      const move = chess.moves({ verbose: true }).find((item) =>
        item.from + item.to + (item.promotion ?? '') === best);
      if (!move) throw new Error('The engine returned an illegal hint.');
      hintUci = best;
      busy = false;
      statusText = 'Your turn.';
      refresh();
      if (move) toast(`Hint: try ${move.san} (green arrow)`);
    } catch (error) {
      if (!disposed && token === gameToken) {
        busy = false;
        statusText = 'Your turn.';
        refresh();
        toast(`Could not get a hint: ${error.message}`);
      }
    }
  }

  function renderInfo(ply, at) {
    clear(dom.info);
    if (!at) {
      dom.info.append(h('b', {}, 'Starting position'), h('p', { class: 'small muted' }, busy ? 'Stockfish is preparing the game.' : 'Play a move to see its rating and coaching tip.'));
      return;
    }
    if (!ply) {
      dom.info.append(h('b', {}, 'Reading the move…'), h('p', { class: 'small muted' }, 'Stockfish is analysing this position. The move rating and tip will appear when it is done.'));
      return;
    }
    const mine = ply.color === userColor;
    const moveNo = `${Math.floor(ply.i / 2) + 1}${ply.color === 'w' ? '.' : '…'}`;
    dom.info.append(
      h('b', { class: `cls-${ply.cls}` },
        h('span', { class: `badge ${ply.cls}`, title: CLS[ply.cls].label }, CLS[ply.cls].glyph),
        `${mine ? 'Your move' : "Bot's move"}: ${moveNo} ${ply.san} — ${CLS[ply.cls].label}`),
      h('p', { class: 'small muted' }, `Accuracy of this move: ${ply.acc}%`));
    const notes = moveNote(ply, {
      fenBefore: fens[ply.i], fenAfter: fens[ply.i + 1], mine,
      openingName: review.opening.name,
    });
    dom.info.append(h('div', { class: `movenote ${['inaccuracy', 'mistake', 'miss', 'blunder'].includes(ply.cls) ? '' : 'good-note'}` },
      notes.map((text) => h('p', { class: 'small' }, text))));
  }

  function renderMoves(at) {
    clear(dom.moves);
    moves.forEach((move, i) => {
      if (i % 2 === 0) dom.moves.append(h('span', { class: 'n' }, `${Math.floor(i / 2) + 1}.`));
      const ply = review?.plies[i];
      dom.moves.append(h('span', {
        class: `m click ${ply?.cls ?? ''} ${at === i + 1 ? 'cur' : ''}`,
        tabindex: 0, role: 'button', title: ply ? CLS[ply.cls].label : 'Being analysed',
        onclick: () => showPosition(i + 1),
        onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); showPosition(i + 1); } },
      }, move.san, ply && BADGED.includes(ply.cls)
        ? h('span', { class: `badge ${ply.cls}`, style: { marginLeft: '.3rem', marginRight: 0, minWidth: '1.1rem', height: '1.1rem', fontSize: '.62rem' } }, CLS[ply.cls].glyph)
        : null));
    });
    if (moves.length % 2 === 1) dom.moves.append(h('span', {}));
    const current = dom.moves.querySelector('.cur');
    if (current) dom.moves.scrollTop = current.offsetTop - dom.moves.clientHeight / 2;
  }

  return () => {
    disposed = true;
    gameToken++;
    clearTimeout(delay);
    board?.destroy();
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  };
}
