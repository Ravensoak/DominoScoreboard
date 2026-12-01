"use strict";
const DEFAULT_TARGET = 120;
const TARGET_KEY = "domino-points-to-win-v1";
let TARGET = loadTarget();
const STORE_KEY = "skyjo-state-v1";
const THEME_KEY = "skyjo-theme-v1";
const LEADERBOARD_ZOOM_KEY = "domino-leaderboard-zoom-v1";
const SPEAK_PLAYER_NAME_KEY = "domino-speak-player-name-v1";
const SPEECH_VOICE_KEY = "domino-speech-voice-v1";
const PLAYER_COLORS = ["#1677e8", "#f28c28", "#f2dc00", "#000000", "#d83b3b", "#249447"];
const EXTRA_PLAYER_COLORS = ["#8c52d8", "#168f9a", "#a25e32", "#d450a5"];

function speechVoiceKey(voice){
  return `${voice.voiceURI || voice.name}::${voice.lang}`;
}
function availableSpeechVoices(){
  return "speechSynthesis" in window ? window.speechSynthesis.getVoices() : [];
}
function preferredSpeechVoice(){
  const voices = availableSpeechVoices();
  const selectedKey = localStorage.getItem(SPEECH_VOICE_KEY);
  if(selectedKey && selectedKey !== "auto"){
    const selected = voices.find(voice=>speechVoiceKey(voice) === selectedKey);
    if(selected) return selected;
  }
  const britishVoices = voices.filter(voice=>/^en-GB\b/i.test(voice.lang));
  return britishVoices.find(voice=>/female|woman|serena|kate|hazel|susan|samantha/i.test(voice.name))
    || britishVoices[0]
    || voices.find(voice=>voice.default)
    || null;
}
function configureSpeechUtterance(utterance){
  const voice = preferredSpeechVoice();
  if(voice){
    utterance.voice = voice;
    utterance.lang = voice.lang;
  } else {
    utterance.lang = "en-GB";
  }
  return utterance;
}

function playerColor(index){
  return PLAYER_COLORS[index] || EXTRA_PLAYER_COLORS[(index-PLAYER_COLORS.length)%EXTRA_PLAYER_COLORS.length];
}
function playerHeaderTextColor(color){
  const value = color.slice(1);
  const red = parseInt(value.slice(0,2),16);
  const green = parseInt(value.slice(2,4),16);
  const blue = parseInt(value.slice(4,6),16);
  return (red*299+green*587+blue*114)/1000 > 145 ? "#17202e" : "#ffffff";
}

function loadTarget(){
  const saved = Number(localStorage.getItem(TARGET_KEY));
  return Number.isSafeInteger(saved) && saved > 0 ? saved : DEFAULT_TARGET;
}

let state = load() || {
  players: [],     // {id, name}
  rounds: [],      // [{ scores:{id:n}, raw:{id:n}, entries:{id:[score,...]} }]
  picks: {},       // working round: id -> {cards:[v,...]}
  lastScorerId: null,
  roundStarterId: null,
  groups: [],      // saved rosters for quick re-use: [{id, names:[...]}]
};
if(!state.groups) state.groups = [];   // migrate states saved before groups existed
if(state.gameType !== "team") state.gameType = "individual";
if(!state.picks) state.picks = {};
if(!Array.isArray(state.passedPlayers)) state.passedPlayers = [];
if(!Object.prototype.hasOwnProperty.call(state,"lastScorerId")){
  state.lastScorerId = state.passedPlayers.length
    ? state.passedPlayers[state.passedPlayers.length - 1]
    : null;
}
delete state.passedPlayers;
if(!state.lastScorerId && state.rounds.length){
  const lastRoundTurns = state.rounds[state.rounds.length - 1].turns;
  if(Array.isArray(lastRoundTurns) && lastRoundTurns.length){
    state.lastScorerId = lastRoundTurns[lastRoundTurns.length - 1].playerId;
  }
}
if(!Array.isArray(state.currentEntries)){
  state.currentEntries = [];
  const maxEntries = Math.max(0,...state.players.map(pl=>state.picks[pl.id]?.cards?.length || 0));
  for(let entryIndex=0;entryIndex<maxEntries;entryIndex++){
    state.players.forEach(pl=>{
      const score = state.picks[pl.id]?.cards?.[entryIndex];
      if(score !== undefined){
        state.currentEntries.push({playerId:pl.id,score:Number(score),playerEntryIndex:entryIndex});
      }
    });
  }
}
if(!Object.prototype.hasOwnProperty.call(state,"roundStarterId")){
  state.roundStarterId = null;
  const lastRound = state.rounds[state.rounds.length - 1];
  if(!state.currentEntries.length && Array.isArray(lastRound?.turns) && lastRound.turns.length){
    const previousStarterIndex = state.players.findIndex(pl=>pl.id===lastRound.turns[0].playerId);
    if(previousStarterIndex >= 0){
      state.roundStarterId = state.players[(previousStarterIndex + 1) % state.players.length].id;
    }
  }
}
if(typeof state.hasScoredOnce !== "boolean"){
  state.hasScoredOnce = state.rounds.length > 0 ||
    Object.values(state.picks).some(picks=>picks && picks.cards && picks.cards.length > 0);
}
delete state.committed; // discard the previous per-player confirmation state
delete state.closerId; // discard the removed first-to-declare setting from saved games
let playerDrag = null;
let animateNextPlayerTurn = false;
let deferPlayerTurnAnimation = false;
let deferLeaderboardSort = false;
let pendingLeaderboardSort = [];
let deferLeaderboardScoreFor = null;
let scorecardUndoStack = [];
let scorecardRedoStack = [];

/* ---------- persistence ---------- */
function save(){ localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
function load(){ try{ return JSON.parse(localStorage.getItem(STORE_KEY)); }catch(e){ return null; } }
function uid(){ return Date.now().toString(36)+Math.random().toString(36).slice(2,6); }

/* ---------- model helpers ---------- */
function getPicks(id){ if(!state.picks[id]) state.picks[id] = { cards:[] }; return state.picks[id]; }
function roundScore(id){
  const cards = getPicks(id).cards;
  return cards.reduce((sum,value)=>sum+Number(value||0),0);
}
// has the current working round had any input yet?
function anyPicks(){
  const anyCards = state.players.some(pl=>{
    const p = state.picks[pl.id];
    return p && p.cards && p.cards.length > 0;
  });
  return anyCards;
}
function hasScoreSelected(id){
  const picks = state.picks[id];
  return !!(picks && picks.cards && picks.cards.length);
}
function startingDominoCount(){ return state.players.length === 2 ? 10 : 7; }
function countDominoesPlayed(id){
  return state.currentEntries.filter(entry=>entry.playerId===id && !entry.isPass).length;
}
function playerIsOutOfDominoes(id){
  return countDominoesPlayed(id) >= startingDominoCount();
}
function teamMembersForPlayer(id){
  const playerIndex = state.players.findIndex(player=>player.id===id);
  if(playerIndex < 0) return [];
  const partnerIndexes = playerIndex % 2 === 0 ? [0,2] : [1,3];
  return partnerIndexes.map(index=>state.players[index]).filter(Boolean);
}
function firstTeamMemberOut(teamMembers){
  const outTimes = teamMembers.map(player=>{
    let count = 0;
    const entryIndex = state.currentEntries.findIndex(entry=>{
      if(entry.playerId===player.id && !entry.isPass) count++;
      return count >= startingDominoCount();
    });
    return {playerId:player.id,entryIndex};
  }).filter(item=>item.entryIndex >= 0);
  return outTimes.sort((a,b)=>a.entryIndex-b.entryIndex)[0]?.playerId || null;
}
function activeScorecardPlayerId(){
  if(state.players.length === 0) return null;
  if(!state.currentEntries.length && state.players.some(pl=>pl.id===state.roundStarterId)){
    return state.roundStarterId;
  }
  const lastIndex = state.players.findIndex(pl=>pl.id===state.lastScorerId);
  for(let offset=1;offset<=state.players.length;offset++){
    const player = state.players[(lastIndex+offset)%state.players.length];
    if(state.gameType !== "team" || !playerIsOutOfDominoes(player.id)) return player.id;
  }
  return null;
}
function scorecardEnabledPlayerId(){
  if(state.gameType === "team"){
    if(state.players.length < 4) return null;
    if(!state.hasScoredOnce && !state.currentEntries.length) return state.players[0].id;
  }
  return activeScorecardPlayerId();
}
function cardClass(v){
  if(v < 0) return "neg";
  if(v === 0) return "zero";
  if(v <= 4) return "low";
  if(v <= 8) return "mid";
  return "high";
}

function totalFor(id){
  let t = 0;
  state.rounds.forEach(r => {
    t += Number(r.scores[id]||0);
  });
  return t;
}
function scoreRows(includeCurrent=false){
  if(state.gameType !== "team") return state.players.map((player,index)=>({
    id:player.id,name:player.name,total:totalFor(player.id)+(includeCurrent && hasScoreSelected(player.id)?roundScore(player.id):0),playerIndex:index,playerIds:[player.id],player
  }));
  return [0,1].map(teamIndex=>{
    const indexes = teamIndex === 0 ? [0,2] : [1,3];
    const members = indexes.map(index=>state.players[index]).filter(Boolean);
    return {
      id:`team-${teamIndex+1}`,
      name:members.length ? members.map(player=>player.name).join(" - ") : `Team ${teamIndex+1}`,
      total:members.reduce((sum,player)=>sum+totalFor(player.id)+(includeCurrent && hasScoreSelected(player.id)?roundScore(player.id):0),0),
      playerIndex:indexes[0],
      playerIds:members.map(player=>player.id),
      members
    };
  });
}
function latestLeaderboardChange(row){
  const ids = row.playerIds || [];
  const currentEntries = state.currentEntries.filter(entry=>ids.includes(entry.playerId));
  if(currentEntries.length){
    const entry = currentEntries[currentEntries.length-1];
    return { value:Number(entry.score||0), lowest:false, firstOut:false, isPass:Boolean(entry.isPass) };
  }
  for(let index=state.rounds.length-1;index>=0;index--){
    const round = state.rounds[index];
    const turns = (round.turns||[]).filter(turn=>ids.includes(turn.playerId) && !turn.autoZero);
    if(turns.length){
      const lowest = ids.some(id=>(round.lowestDominoIds||[]).includes(id));
      const firstOut = ids.includes(round.firstOutPlayerId);
      return {
        value:firstOut ? 1 : lowest ? 1 : Number(turns[turns.length-1].score||0),
        lowest,
        firstOut,
        isPass:Boolean(turns[turns.length-1].isPass)
      };
    }
    const hasRaw = ids.some(id=>Object.prototype.hasOwnProperty.call(round.raw||{},id));
    if(hasRaw){
      const lowest = ids.some(id=>(round.lowestDominoIds||[]).includes(id));
      const firstOut = ids.includes(round.firstOutPlayerId);
      const value = firstOut || lowest ? 1 : Number(round.raw[ids.find(id=>Object.prototype.hasOwnProperty.call(round.raw||{},id))]||0);
      return {value,lowest,firstOut};
    }
  }
  return null;
}
function highestTotal(){
  const rows = scoreRows();
  return rows.length ? Math.max(...rows.map(row=>row.total)) : 0;
}
function gameOver(){ return highestTotal() >= TARGET; }

/* ---------- rendering ---------- */
function setTilePanelsExpanded(expanded){
  document.querySelectorAll(".tile-collapse-toggle").forEach(button=>{
    const panel = document.getElementById(button.dataset.collapseTarget);
    if(!panel) return;
    panel.hidden = !expanded;
    button.setAttribute("aria-expanded",String(expanded));
    button.textContent = expanded ? "−" : "+";
    const action = expanded ? "Collapse" : "Expand";
    button.setAttribute("aria-label",`${action} ${button.dataset.tileName}`);
    button.title = `${action} ${button.dataset.tileName}`;
  });
}
function render(){
  setTilePanelsExpanded(!(state.hasScoredOnce && !gameOver()));
  updateGameStatus();
  renderWin();
  renderGameResults();
  renderStandings();
  if(!deferPlayerTurnAnimation) renderRoundEntry();
  renderHistory();
  renderGroups();
  updateGameTypeControls();
  const playerLimitReached = state.players.length >= 4;
  document.getElementById("newPlayerName").disabled = playerLimitReached;
  document.getElementById("addPlayerBtn").disabled = playerLimitReached;
  document.getElementById("newPlayerName").placeholder = playerLimitReached ? "Maximum 4 players" : "Add player name…";
  document.getElementById("roundNumber").textContent = String(state.rounds.length + 1);
  const endRoundButton = document.getElementById("endRoundBtn");
  endRoundButton.hidden = !state.hasScoredOnce;
  endRoundButton.disabled = gameOver();
  updateScorecardHistoryControls();
  save();
}

function updateGameStatus(){
  const complete = gameOver();
  const inProgress = state.hasScoredOnce && !complete;
  const waitingForPlayers = !inProgress && (
    state.players.length === 0 ||
    (state.gameType === "individual" && state.players.length === 1) ||
    (state.gameType === "team" && state.players.length < 4)
  );
  const status = document.getElementById("gameStatus");
  const label = document.getElementById("gameStatusText");
  if(!status || !label) return;
  status.classList.toggle("is-in-progress", inProgress);
  label.textContent = complete ? "Game Complete" : inProgress ? "Game in Progress" : waitingForPlayers ? "Awaiting Players" : "Ready to Start";
  status.title = waitingForPlayers
    ? state.gameType === "team" ? "Team games needs 4 players" : "Individual games needs a minimum of 2 players"
    : "";
}

function scorecardSnapshot(){
  return {
    picks: JSON.parse(JSON.stringify(state.picks)),
    rounds: JSON.parse(JSON.stringify(state.rounds)),
    currentEntries: JSON.parse(JSON.stringify(state.currentEntries)),
    lastScorerId: state.lastScorerId,
    roundStarterId: state.roundStarterId,
  };
}
function recordScorecardChange(){
  scorecardUndoStack.push(scorecardSnapshot());
  if(scorecardUndoStack.length > 100) scorecardUndoStack.shift();
  scorecardRedoStack = [];
}
function restoreScorecardSnapshot(snapshot){
  state.picks = snapshot.picks;
  state.rounds = snapshot.rounds;
  state.currentEntries = snapshot.currentEntries;
  state.lastScorerId = snapshot.lastScorerId;
  state.roundStarterId = snapshot.roundStarterId;
}
function updateScorecardHistoryControls(){
  const undoDisabled = scorecardUndoStack.length === 0;
  const redoDisabled = scorecardRedoStack.length === 0;
  document.getElementById("scorecardUndo").disabled = undoDisabled;
  document.getElementById("scorecardRedo").disabled = redoDisabled;
}
function undoScorecardAction(){
  if(scorecardUndoStack.length === 0) return;
  scorecardRedoStack.push(scorecardSnapshot());
  restoreScorecardSnapshot(scorecardUndoStack.pop());
  render();
}
function redoScorecardAction(){
  if(scorecardRedoStack.length === 0) return;
  scorecardUndoStack.push(scorecardSnapshot());
  restoreScorecardSnapshot(scorecardRedoStack.pop());
  render();
}
function clearScorecardHistory(){
  scorecardUndoStack = [];
  scorecardRedoStack = [];
}

function ordinal(place){
  const remainder = place % 100;
  if(remainder >= 11 && remainder <= 13) return place + "th";
  return place + ({1:"st",2:"nd",3:"rd"}[place % 10] || "th");
}

function renderGameResults(){
  const backdrop = document.getElementById("resultsBackdrop");
  if(!gameOver() || state.players.length === 0){
    state.resultsDismissedFor = null;
    backdrop.hidden = true;
    return;
  }
  const results = scoreRows().sort((a,b)=>b.total-a.total || a.playerIndex-b.playerIndex);
  const resultKey = results.map(result=>`${result.id}:${result.total}`).join("|");
  if(state.resultsDismissedFor === resultKey) return;

  const winningScore = results[0].total;
  const winners = results.filter(result=>result.total === winningScore);
  const winnerNames = winners.map(result=>escapeHtml(result.name)).join(" - ");
  document.getElementById("resultsWinner").innerHTML = winners.length > 1
    ? `${winnerNames} tie with <b>${winningScore}</b> ${winningScore === 1 ? "point" : "points"}.`
    : `${winnerNames} wins with <b>${winningScore}</b> ${winningScore === 1 ? "point" : "points"}.`;

  let previousScore = null;
  let place = 0;
  document.getElementById("resultsList").innerHTML = results.map((result,index)=>{
    if(result.total !== previousScore) place = index + 1;
    previousScore = result.total;
    return `<li class="result-row ${result.total === winningScore ? "winner" : ""}">
      <span class="result-place">${ordinal(place)}</span>
      <span class="result-name">${escapeHtml(result.name)}</span>
      <span class="result-score">${result.total}</span>
    </li>`;
  }).join("");
  backdrop.hidden = false;
}

function returnToScoreboard(){
  const results = scoreRows().sort((a,b)=>b.total-a.total || a.playerIndex-b.playerIndex);
  state.resultsDismissedFor = results.map(result=>`${result.id}:${result.total}`).join("|");
  document.getElementById("resultsBackdrop").hidden = true;
  updateScorecardHistoryControls();
  save();
  document.getElementById("standings").scrollIntoView({behavior:"smooth",block:"start"});
}

function renderWin(){
  const wrap = document.getElementById("winWrap");
  if(!gameOver() || state.players.length === 0){ wrap.innerHTML = ""; return; }
  const high = highestTotal();
  const winnersList = scoreRows().filter(row => row.total === high);
  const names = winnersList.map(row=>row.name).join(" - ");
  const txt = winnersList.length>1
    ? "🏆 Tie at " + high + "! " + names + " win"
    : "🏆 " + names + " wins with " + high + "!";
  wrap.innerHTML = '<section><div class="winbanner">'+escapeHtml(txt)+'</div></section>';
}

function renderStandings(){
  const el = document.getElementById("standings");
  const previousRows = new Map([...el.querySelectorAll(".prow")].map((row,index)=>[
    row.dataset.playerId,
    { top:row.getBoundingClientRect().top, total:Number(row.querySelector(".tot-value").textContent), index }
  ]));
  if(state.players.length === 0){
    el.innerHTML = '<div class="empty">No players yet — go to the Players section to add.</div>';
    return;
  }
  const sorted = scoreRows(true).sort((a,b)=>b.total-a.total || a.playerIndex-b.playerIndex);
  const high = Math.max(...sorted.map(row=>row.total));
  const activeTurnId = activeScorecardPlayerId();
  const activeTurnIndex = state.players.findIndex(player=>player.id===activeTurnId);
  const turnColor = activeTurnIndex >= 0 ? playerColor(activeTurnIndex) : "#1682a2";
  const turnIndicatorHtml = `<span class="turn-indicator" style="--turn-color:${turnColor}" role="img" aria-label="Current turn to score" title="Current turn to score"></span>`;
  el.innerHTML = sorted.map((pl,i)=>{
    const playerIndex = pl.playerIndex;
    const tot = pl.total;
    const room = Math.max(0, TARGET - tot);
    const isLead = tot === high;
    const isTurn = pl.playerIds.includes(activeTurnId);
    const isOut = tot >= TARGET;
    const pct = Math.min(100, tot/TARGET*100);
    const change = latestLeaderboardChange(pl);
    const nameHtml = state.gameType === "team"
      ? `<span class="player-name-text team-player-names">${pl.members.map((member,index)=>`${index ? '<span class="team-name-join"> - </span>' : ""}<span class="team-member-name" data-player-id="${member.id}">${member.id===activeTurnId && !deferPlayerTurnAnimation ? turnIndicatorHtml : ""}<span class="team-member-label">${escapeHtml(member.name)}</span></span>`).join("")}</span>`
      : `${isTurn && !deferPlayerTurnAnimation ? turnIndicatorHtml : ""}<span class="player-name-text">${escapeHtml(pl.name)}</span>`;
    const awayHtml = isOut ? '<b>OVER '+TARGET+'</b>'
                           : '<b>'+room+'</b><br>to '+TARGET;
    return `<div class="prow ${isOut?'out':''} ${isLead?'lead':''} ${(!isOut&&room<=20&&!isLead)?'danger':''}" data-player-id="${pl.id}" style="--player-color:${playerColor(playerIndex)}">
      <div class="rank">${i+1}</div>
      <div style="flex:1 1 auto; min-width:0;">
        <div class="nm" ${state.gameType === "team" ? "" : `onclick="renamePlayer('${pl.id}')" title="tap to rename"`}>
          ${nameHtml}
        </div>
        <div class="barwrap"><div class="bar" style="width:${pct}%"></div></div>
      </div>
      <div class="tot"><span class="tot-value">${tot}</span>${change ? `<small class="recent-score">${change.isPass ? 'Pass' : `+${change.value}`}${change.lowest ? '<span>LD</span>' : ''}${change.firstOut ? '<span>FO</span>' : ''}</small>` : ''}</div>
      <div class="away">${awayHtml}</div>
      ${state.gameType === "team" ? "" : `<div class="x" onclick="deletePlayer('${pl.id}')" title="remove">✕</div>`}
    </div>`;
  }).join("");

  const rows = [...el.querySelectorAll(".prow")];
  rows.forEach((row,index)=>{
    const before = previousRows.get(row.dataset.playerId);
    if(!before) return;
    const afterTop = row.getBoundingClientRect().top;
    const scoreChanged = before.total !== Number(row.querySelector(".tot-value").textContent);
    const moved = Math.abs(before.top - afterTop) > 1;
    if(moved && deferLeaderboardSort){
      row.style.transform = `translateY(${before.top-afterTop}px)`;
      row.style.transition = "none";
      pendingLeaderboardSort.push({playerId:row.dataset.playerId, offset:before.top-afterTop});
    } else if(moved){
      row.style.transform = `translateY(${before.top-afterTop}px)`;
      row.style.transition = "none";
    }
    const deferScore = scoreChanged && row.dataset.playerId === deferLeaderboardScoreFor;
    if(scoreChanged && !deferScore) row.classList.add("score-updated");
    if(moved && !deferLeaderboardSort) requestAnimationFrame(()=>{
      row.style.transition = "transform 1100ms cubic-bezier(.2,.72,.22,1)";
      row.style.transform = "translateY(0)";
      window.setTimeout(()=>{ row.style.transition=""; row.style.transform=""; },1150);
    });
    if(scoreChanged && !deferScore) window.setTimeout(()=>row.classList.remove("score-updated"),1150);
  });
}

function refreshLeaderboardTurnIndicator(){
  const activeId = activeScorecardPlayerId();
  document.querySelectorAll(".prow").forEach(row=>{
    row.querySelector(".turn-indicator")?.remove();
    const rowInfo = scoreRows().find(item=>item.id===row.dataset.playerId);
    if(!rowInfo?.playerIds.includes(activeId)) return;
    const playerIndex = state.players.findIndex(player=>player.id===activeId);
    const indicator = document.createElement("span");
    indicator.className = "turn-indicator";
    indicator.style.setProperty("--turn-color",playerColor(playerIndex));
    indicator.setAttribute("role","img");
    indicator.setAttribute("aria-label","Current turn to score");
    indicator.title = "Current turn to score";
    if(state.gameType === "team"){
      const memberName = [...row.querySelectorAll(".team-member-name")].find(element=>element.dataset.playerId===activeId);
      const memberLabel = memberName?.querySelector(".team-member-label");
      memberName?.insertBefore(indicator,memberLabel || null);
    } else {
      const name = row.querySelector(".nm");
      name?.insertBefore(indicator,name.querySelector(".player-name-text"));
    }
  });
}

function renderRoundEntry(){
  const el = document.getElementById("roundEntry");
  const activePlayerId = scorecardEnabledPlayerId();
  const gameFinished = gameOver();
  const waitingForSecondPlayer = state.gameType === "individual" && !state.hasScoredOnce && state.players.length === 1;
  const waitingForTeamRoster = state.gameType === "team" && state.players.length < 4;
  const showAllCards = !state.hasScoredOnce;
  const visiblePlayers = showAllCards
    ? state.players
    : state.players.filter(pl=>pl.id===activePlayerId);
  const startingDominoes = startingDominoCount();
  const previousOrder = new Map([...el.querySelectorAll(".player-round")].map((card,index)=>[
    card.dataset.playerId,
    {top:card.getBoundingClientRect().top,index}
  ]));
  if(state.players.length === 0){
    animateNextPlayerTurn = false;
    el.innerHTML = '<div class="empty">Add players to begin scoring a round.</div>';
    return;
  }
  if(visiblePlayers.length === 0){
    animateNextPlayerTurn = false;
    el.innerHTML = '<div class="round-complete"><p>All players have entered their scores.</p></div>';
    return;
  }
  el.innerHTML = visiblePlayers.map(pl=>{
    const index = state.players.indexOf(pl);
    const headerColor = playerColor(index);
    const dominoesPlayed = countDominoesPlayed(pl.id);
    const dominoesLeft = Math.max(0,startingDominoes-dominoesPlayed);
    const isActive = pl.id === activePlayerId && !waitingForSecondPlayer && !gameFinished;
    const isLocked = pl.id !== activePlayerId || waitingForSecondPlayer || gameFinished;
    const scorePadBtns = [1,2,3,4,6,8].map(v=>
      `<button type="button" class="score-pad-btn" aria-pressed="false" ${isActive?'':'disabled'} onclick="selectScorePad('${pl.id}',${v},this)">${v}</button>`
    ).join("");
    return `<div class="player-round ${isActive?'is-active':'is-locked'}${isActive && animateNextPlayerTurn && !deferPlayerTurnAnimation?' turn-enter':''}" data-player-id="${pl.id}" style="--player-color:${headerColor}" aria-disabled="${isLocked}">
      <div class="pr-head" style="--player-color:${headerColor};--player-text-color:${playerHeaderTextColor(headerColor)}">
        ${showAllCards ? `<button type="button" class="drag-handle" aria-label="Reorder ${escapeHtml(pl.name)}; use the up and down arrow keys" title="Drag to reorder players">⠿</button>` : ""}
        <div class="nm">${escapeHtml(pl.name)}</div>
        <span class="dominoes-left" aria-label="${dominoesLeft} dominoes remain to play">${dominoesLeft}<svg class="dominoes-left-icon" viewBox="0 0 16 20" aria-hidden="true" focusable="false"><rect x="1.5" y="1.5" width="13" height="17" rx="2"/><path d="M2 10h12"/><circle cx="5" cy="6" r=".8"/><circle cx="11" cy="14" r=".8"/></svg>remain</span>
        <span class="player-order">PLAYER ${String(index+1).padStart(2,"0")}</span>
      </div>
      <div class="pr-body">
        <div class="score-pad-section">
        <div class="score-pad"><div class="score-pad-zero-row"><button type="button" class="score-pad-btn score-pad-zero" aria-pressed="false" ${isActive?'':'disabled'} onclick="selectScorePad('${pl.id}',0,this)">0</button><button type="button" class="score-pad-btn score-pad-pass" aria-label="Pass (score zero)" aria-pressed="false" ${isActive?'':'disabled'} onclick="selectScorePad('${pl.id}',0,this)">Pass</button></div>${scorePadBtns}</div>
        </div>
      </div>
      <div class="pr-foot">
        <span class="hint">${gameFinished?'Game complete':waitingForTeamRoster?'Add 4 players to start':waitingForSecondPlayer?'Add a second player to start':isActive?'':'Waiting for previous player'}</span>
      </div>
    </div>`;
  }).join("");
  animateNextPlayerTurn = false;

  [...el.querySelectorAll(".player-round")].forEach((card,index)=>{
    const previous = previousOrder.get(card.dataset.playerId);
    if(!previous || previous.index === index) return;
    const newTop = card.getBoundingClientRect().top;
    card.style.transform = `translateY(${previous.top-newTop}px)`;
    card.style.transition = "none";
    requestAnimationFrame(()=>{
      card.style.transition = "transform 700ms cubic-bezier(.2,.72,.22,1)";
      card.style.transform = "translateY(0)";
      window.setTimeout(()=>{card.style.transition="";card.style.transform="";},750);
    });
  });
}

function clearPlayerDrag(){
  if(!playerDrag) return;
  document.querySelectorAll(".player-round.dragging,.player-round.drop-before,.player-round.drop-after")
    .forEach(card=>card.classList.remove("dragging","drop-before","drop-after"));
  playerDrag = null;
}

function handlePlayerPointerDown(event){
  const handle = event.target.closest(".drag-handle");
  if(!handle || (event.pointerType === "mouse" && event.button !== 0)) return;
  const card = handle.closest(".player-round");
  if(!card) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  playerDrag = {id:card.dataset.playerId,pointerId:event.pointerId,startY:event.clientY,lastY:event.clientY,active:false};
}

function handlePlayerPointerMove(event){
  if(!playerDrag || event.pointerId !== playerDrag.pointerId) return;
  playerDrag.lastY = event.clientY;
  const source = document.querySelector(`.player-round[data-player-id="${playerDrag.id}"]`);
  if(!source) return;
  if(!playerDrag.active && Math.abs(event.clientY-playerDrag.startY) < 6) return;
  playerDrag.active = true;
  source.classList.add("dragging");
  source.style.transform = `translateY(${event.clientY-playerDrag.startY}px)`;
  document.querySelectorAll(".player-round.drop-before,.player-round.drop-after")
    .forEach(card=>card.classList.remove("drop-before","drop-after"));
  const target = document.elementsFromPoint(event.clientX,event.clientY)
    .map(element=>element.closest(".player-round"))
    .find(card=>card && card !== source);
  if(target){
    const rect = target.getBoundingClientRect();
    target.classList.add(event.clientY > rect.top+rect.height/2 ? "drop-after" : "drop-before");
  }
}

function handlePlayerPointerUp(event){
  if(!playerDrag || event.pointerId !== playerDrag.pointerId) return;
  const drag = playerDrag;
  const source = document.querySelector(`.player-round[data-player-id="${drag.id}"]`);
  let target = null;
  let after = false;
  if(drag.active){
    target = document.elementsFromPoint(event.clientX,event.clientY)
      .map(element=>element.closest(".player-round"))
      .find(card=>card && card !== source);
    if(target){
      const rect = target.getBoundingClientRect();
      after = event.clientY > rect.top+rect.height/2;
    }
  }
  if(source) source.style.transform = "";
  clearPlayerDrag();
  if(!target) return;
  const fromIndex = state.players.findIndex(player=>player.id===drag.id);
  const targetIndex = state.players.findIndex(player=>player.id===target.dataset.playerId);
  if(fromIndex < 0 || targetIndex < 0) return;
  let insertIndex = targetIndex + (after ? 1 : 0);
  const [player] = state.players.splice(fromIndex,1);
  if(fromIndex < insertIndex) insertIndex--;
  state.players.splice(insertIndex,0,player);
  if(fromIndex !== insertIndex) render();
}

function handlePlayerHandleKeydown(event){
  if(event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  const handle = event.target.closest(".drag-handle");
  if(!handle) return;
  event.preventDefault();
  const id = handle.closest(".player-round").dataset.playerId;
  const index = state.players.findIndex(player=>player.id===id);
  const nextIndex = Math.max(0,Math.min(state.players.length-1,index+(event.key === "ArrowUp" ? -1 : 1)));
  if(index === nextIndex) return;
  const [player] = state.players.splice(index,1);
  state.players.splice(nextIndex,0,player);
  render();
  document.querySelector(`.player-round[data-player-id="${id}"] .drag-handle`)?.focus();
}

function renderHistory(){
  const t = document.getElementById("history");
  if(state.players.length === 0){ t.innerHTML = ""; return; }
  let head = '<thead><tr><th>Round No.</th>' +
    state.players.map((pl,index)=>{
      const color = playerColor(index);
      return `<th style="background-color:${color};color:${playerHeaderTextColor(color)}">${escapeHtml(pl.name)}</th>`;
    }).join("") +
    '</tr></thead>';
  const historyRows = [];
  const playerCount = state.players.length;
  function addTurnRows(turns,roundIndex,kind,hasBonus=false){
    for(let start=0;start<turns.length;start+=playerCount){
      const end = Math.min(start+playerCount,turns.length);
      historyRows.push({
        roundIndex,
        kind,
        entries:turns.slice(start,end).map((entry,offset)=>({
          ...entry,
          entryIndex:start+offset
        })),
        hasBonus,
        isLastCycle:end===turns.length,
        isComplete:end-start===playerCount
      });
    }
  }
  state.rounds.forEach((round,roundIndex)=>{
    if(Array.isArray(round.turns) && round.turns.length){
      addTurnRows(round.turns,roundIndex,"cycle",(round.lowestDominoIds||[]).length>0);
    } else {
      const hasBonus = (round.lowestDominoIds||[]).length>0;
      historyRows.push({roundIndex,kind:"round",scores:hasBonus?(round.raw||round.scores):round.scores,hasBonus});
    }
    if((round.lowestDominoIds||[]).length){
      historyRows.push({roundIndex,kind:"lowest-domino",playerIds:round.lowestDominoIds});
    }
    if(round.firstOutPlayerId){
      historyRows.push({roundIndex,kind:"first-out",playerId:round.firstOutPlayerId});
    }
  });
  if(state.currentEntries.length){
    addTurnRows(state.currentEntries,state.rounds.length,"current-cycle");
  }
  let rows = historyRows.map(row=>{
    const cells = state.players.map(pl=>{
      if(row.kind === "cycle" || row.kind === "current-cycle"){
        const entry = row.entries.find(item=>item.playerId===pl.id);
        if(!entry) return "<td></td>";
        if(entry.isPass) return "<td></td>";
        const title = entry.autoZero ? ' title="No score entered; recorded as 0"' : "";
        return `<td><div class="scorecell"${title}>${Number(entry.score||0)}</div></td>`;
      }
      if(row.kind === "lowest-domino"){
        return row.playerIds.includes(pl.id)
          ? '<td><div class="lowest-domino-award"><span class="lowest-domino-score">1</span><span class="lowest-domino-label" title="Lowest domino">LD</span></div></td>'
          : '<td><div class="lowest-domino-zero">0</div></td>';
      }
      if(row.kind === "first-out"){
        return row.playerId === pl.id
          ? '<td><div class="lowest-domino-award"><span class="lowest-domino-score">1</span><span class="lowest-domino-label" title="First out">FO</span></div></td>'
          : "<td></td>";
      }
      const value = Number(row.scores?.[pl.id]||0);
      return `<td><div class="scorecell">${value}</div></td>`;
    }).join("");
    const rowClass = (row.kind === "current-cycle" || row.kind === "cycle") && !row.isComplete ? "score-row-incomplete" : "";
    return `<tr class="${rowClass}"><td class="rndlbl">${row.roundIndex+1}</td>${cells}</tr>`;
  }).join("");
  if(historyRows.length === 0){
    rows = `<tr><td class="rndlbl">—</td><td colspan="${state.players.length}" class="empty" style="padding:10px;">No scores entered yet.</td></tr>`;
  }
  let foot = '<tfoot><tr><td class="rndlbl">Σ</td>' +
    state.players.map(pl=>`<td>${totalFor(pl.id)+roundScore(pl.id)}</td>`).join("") +
    '</tr></tfoot>';
  t.innerHTML = head + '<tbody>'+rows+'</tbody>' + foot;
}

function renderGroups(){
  const el = document.getElementById("groups");
  if(!el) return;
  if(!state.groups || state.groups.length === 0){ el.innerHTML = ""; return; }
  el.innerHTML = '<div class="groups-lbl">Saved player groups — tap to start a new game</div>' +
    state.groups.map(g=>
      `<div class="grp">
        <button class="grp-use" onclick="useGroup('${g.id}')" title="new game with these players">${escapeHtml(g.names.join(", "))}</button>
        <span class="grp-x" onclick="deleteGroup('${g.id}')" title="remove group">✕</span>
      </div>`
    ).join("");
}

/* ---------- actions ---------- */
function addPlayer(){
  if(state.players.length >= 4) return;
  const inp = document.getElementById("newPlayerName");
  const name = inp.value.trim();
  if(!name) return;
  clearScorecardHistory();
  state.players.push({ id:uid(), name });
  inp.value = "";
  render();
}
async function deletePlayer(id){
  const pl = state.players.find(p=>p.id===id);
  if(!pl) return;
  if(!(await confirmModal("Remove "+pl.name+"? Their scores in all rounds will be dropped.", "Remove"))) return;
  clearScorecardHistory();
  const removedIndex = state.players.findIndex(player=>player.id===id);
  state.players = state.players.filter(p=>p.id!==id);
  delete state.picks[id];
  state.currentEntries = state.currentEntries.filter(entry=>entry.playerId!==id);
  if(state.lastScorerId===id) state.lastScorerId = null;
  if(state.roundStarterId===id){
    state.roundStarterId = state.players.length ? state.players[Math.min(removedIndex,state.players.length-1)].id : null;
  }
  state.rounds.forEach(r=>{
    delete r.scores[id];
    if(r.raw) delete r.raw[id];
    if(r.entries) delete r.entries[id];
    if(r.turns) r.turns = r.turns.filter(entry=>entry.playerId!==id);
    if(r.lowestDominoIds) r.lowestDominoIds = r.lowestDominoIds.filter(playerId=>playerId!==id);
  });
  render();
}
function renamePlayer(id){
  const pl = state.players.find(p=>p.id===id);
  if(!pl) return;
  const nn = prompt("Rename player:", pl.name);
  if(nn && nn.trim()){ pl.name = nn.trim().slice(0,18); render(); }
}
function animateScoreToLeaderboard(score, sourceRect, playerId, previousTotal, nextTotal){
  const finishSort = ()=>{
    deferLeaderboardSort = false;
    deferLeaderboardScoreFor = null;
    const scoreRow = document.querySelector(`.prow[data-player-id="${playerId}"]`);
    const scoreTotal = scoreRow?.querySelector(".tot-value");
    if(scoreTotal){
      scoreTotal.textContent = String(nextTotal);
      scoreRow.classList.remove("score-updated");
      void scoreTotal.offsetWidth;
      scoreRow.classList.add("score-updated");
      window.setTimeout(()=>scoreRow.classList.remove("score-updated"),1150);
    }
    pendingLeaderboardSort.forEach(({playerId:id,offset})=>{
      const row = document.querySelector(`.prow[data-player-id="${id}"]`);
      if(!row) return;
      row.style.transform = `translateY(${offset}px)`;
      row.style.transition = "none";
      requestAnimationFrame(()=>{
        row.style.transition = "transform 1100ms cubic-bezier(.2,.72,.22,1)";
        row.style.transform = "translateY(0)";
        window.setTimeout(()=>{ row.style.transition=""; row.style.transform=""; },1150);
      });
    });
    pendingLeaderboardSort = [];
    if(deferPlayerTurnAnimation){
      deferPlayerTurnAnimation = false;
      animateNextPlayerTurn = true;
      refreshLeaderboardTurnIndicator();
      renderRoundEntry();
    }
  };
  if(!sourceRect || window.matchMedia("(prefers-reduced-motion: reduce)").matches){ finishSort(); return; }
  const total = document.querySelector(`.prow[data-player-id="${playerId}"] .tot-value`);
  if(!total){ finishSort(); return; }
  total.textContent = String(previousTotal);
  const targetRect = total.getBoundingClientRect();
  const flyer = document.createElement("div");
  flyer.className = "score-flight";
  flyer.setAttribute("aria-hidden","true");
  flyer.textContent = String(score);
  flyer.style.left = `${sourceRect.left}px`;
  flyer.style.top = `${sourceRect.top}px`;
  flyer.style.width = `${sourceRect.width}px`;
  flyer.style.height = `${sourceRect.height}px`;
  document.body.appendChild(flyer);
  const dx = targetRect.left + targetRect.width/2 - (sourceRect.left + sourceRect.width/2);
  const dy = targetRect.top + targetRect.height/2 - (sourceRect.top + sourceRect.height/2);
  const animation = flyer.animate([
    { transform:"translate(0,0) scale(1)", opacity:1 },
    { transform:`translate(${dx}px,${dy}px) scale(.55)`, opacity:.15 }
  ], { duration:650, easing:"cubic-bezier(.2,.72,.22,1)" });
  const scorepadAnimations = [...document.querySelectorAll(".player-round.turn-enter")]
    .flatMap(playerRound=>playerRound.getAnimations());
  animation.onfinish = ()=>{
    flyer.remove();
    Promise.allSettled(scorepadAnimations.map(scorepadAnimation=>scorepadAnimation.finished))
      .then(finishSort);
  };
}
function selectScorePad(id,v,sourceButton){
  if(gameOver()) return;
  if((state.gameType === "individual" && !state.hasScoredOnce && state.players.length === 1) || id !== scorecardEnabledPlayerId()) return;
  const scoringPlayer = state.players.find(player=>player.id===id);
  const playerIndex = state.players.findIndex(player=>player.id===id);
  const leaderboardRowId = state.gameType === "team" ? `team-${playerIndex % 2 === 0 ? 1 : 2}` : id;
  const previousTotal = Number(document.querySelector(`.prow[data-player-id="${leaderboardRowId}"] .tot-value`)?.textContent || 0);
  const sourceRect = sourceButton?.getBoundingClientRect();
  sourceButton?.blur();
  deferLeaderboardSort = true;
  pendingLeaderboardSort = [];
  deferLeaderboardScoreFor = leaderboardRowId;
  deferPlayerTurnAnimation = true;
  recordScorecardChange();
  state.hasScoredOnce = true;
  const playerEntryIndex = getPicks(id).cards.length;
  const score = Number(v);
  if(localStorage.getItem(SPEAK_PLAYER_NAME_KEY) !== "false" && scoringPlayer?.name && "speechSynthesis" in window){
    window.speechSynthesis.cancel();
    const isPass = sourceButton?.classList.contains("score-pad-pass");
    const spokenScore = isPass ? "Knocking" : `${score} ${score === 1 ? "point" : "points"}`;
    const announcement = configureSpeechUtterance(new SpeechSynthesisUtterance(`${scoringPlayer.name}, ${spokenScore}`));
    window.speechSynthesis.speak(announcement);
  }
  const isPass = Boolean(sourceButton?.classList.contains("score-pad-pass"));
  getPicks(id).cards.push(score);
  state.currentEntries.push({playerId:id,score,playerEntryIndex,isPass});
  state.lastScorerId = id;
  const nextTotal = scoreRows(true).find(row=>row.id===leaderboardRowId)?.total ?? previousTotal + score;
  animateNextPlayerTurn = true;
  const startingDominoes = startingDominoCount();
  let firstOutPlayerId = null;
  if(!isPass && countDominoesPlayed(id) >= startingDominoes){
    if(state.gameType === "individual"){
      firstOutPlayerId = id;
    } else {
      const teamMembers = teamMembersForPlayer(id);
      if(teamMembers.length === 2 && teamMembers.every(player=>playerIsOutOfDominoes(player.id))){
        firstOutPlayerId = firstTeamMemberOut(teamMembers);
      }
    }
  }
  if(firstOutPlayerId){
    commitRound([],firstOutPlayerId);
    showFirstOutNotice(firstOutPlayerId);
    announceFirstOut(firstOutPlayerId);
    animateScoreToLeaderboard(score,sourceRect,leaderboardRowId,previousTotal,nextTotal);
    return;
  }
  if(scoreRows(true).some(row=>row.total >= TARGET)){
    commitRound();
    animateScoreToLeaderboard(score,sourceRect,leaderboardRowId,previousTotal,nextTotal);
    return;
  }
  render();
  animateScoreToLeaderboard(score,sourceRect,leaderboardRowId,previousTotal,nextTotal);
}
function commitRound(lowestDominoIds=[],firstOutPlayerId=null){
  if(state.players.length === 0){ alert("Add players first."); return; }

  const roundStarterId = state.currentEntries[0]?.playerId || activeScorecardPlayerId();

  const raw = {};
  state.players.forEach(pl=>{ raw[pl.id] = roundScore(pl.id); });

  recordScorecardChange();
  const turns = state.currentEntries.map(entry=>({...entry}));
  const playerCount = state.players.length;
  if(turns.length) state.lastScorerId = turns[turns.length-1].playerId;
  const scores = {...raw};
  const validLowestDominoIds = [...new Set(lowestDominoIds)]
    .filter(id=>state.players.some(pl=>pl.id===id));
  validLowestDominoIds.forEach(id=>{ scores[id] = Number(scores[id]||0) + 1; });
  const validFirstOutPlayerId = firstOutPlayerId && state.players.some(pl=>pl.id===firstOutPlayerId)
    ? firstOutPlayerId
    : null;
  if(validFirstOutPlayerId) scores[validFirstOutPlayerId] = Number(scores[validFirstOutPlayerId]||0) + 1;
  state.rounds.push({ scores, raw, turns, lowestDominoIds:validLowestDominoIds, firstOutPlayerId:validFirstOutPlayerId });
  const starterIndex = state.players.findIndex(pl=>pl.id===roundStarterId);
  state.roundStarterId = state.players[(Math.max(0,starterIndex)+1)%playerCount].id;
  rememberGroup();  // this roster is now a reusable player group
  state.picks = {};
  state.currentEntries = [];
  render();
  window.scrollTo({ top:0, behavior:"smooth" });
}

function showFirstOutNotice(playerId){
  const player = state.players.find(item=>item.id===playerId);
  document.getElementById("firstOutTitle").textContent = `End of Round ${state.rounds.length}`;
  document.getElementById("firstOutMessage").textContent = `${player?.name || "The player"} is First Out.`;
  const backdrop = document.getElementById("firstOutBackdrop");
  backdrop.hidden = false;
  backdrop.classList.add("show");
  document.getElementById("continueFirstOut").focus();
}
function announceFirstOut(playerId){
  if(localStorage.getItem(SPEAK_PLAYER_NAME_KEY) === "false" || !("speechSynthesis" in window)) return;
  const player = state.players.find(item=>item.id===playerId);
  if(!player?.name) return;
  const announcement = configureSpeechUtterance(new SpeechSynthesisUtterance(`${player.name} is first out, 1 point is awarded`));
  window.speechSynthesis.speak(announcement);
}
function closeFirstOutNotice(){
  const backdrop = document.getElementById("firstOutBackdrop");
  backdrop.classList.remove("show");
  backdrop.hidden = true;
}
function announceNextRoundStart(){
  if(localStorage.getItem(SPEAK_PLAYER_NAME_KEY) === "false" || !("speechSynthesis" in window)) return;
  const roundAnnouncement = configureSpeechUtterance(new SpeechSynthesisUtterance(`Round number ${state.rounds.length + 1}`));
  roundAnnouncement.onend = ()=>{
    const starter = state.players.find(player=>player.id===state.roundStarterId);
    if(!starter) return;
    const startAnnouncement = configureSpeechUtterance(new SpeechSynthesisUtterance(`${starter.name}, your turn to start`));
    window.speechSynthesis.speak(startAnnouncement);
  };
  window.speechSynthesis.speak(roundAnnouncement);
}
function continueAfterFirstOut(){
  closeFirstOutNotice();
  if("speechSynthesis" in window) window.speechSynthesis.cancel();
  announceNextRoundStart();
}

function groupKey(names){ return names.map(n=>n.trim().toLowerCase()).sort().join("\u0001"); }
function rememberGroup(){
  const names = state.players.map(p=>p.name.trim()).filter(Boolean);
  if(names.length === 0) return;
  const key = groupKey(names);
  if(state.groups.some(g=> groupKey(g.names) === key)) return; // identical roster already saved
  state.groups.push({ id:uid(), names });
}
async function useGroup(id){
  const g = state.groups.find(x=>x.id===id);
  if(!g) return;
  if((state.rounds.length > 0 || anyPicks()) &&
     !(await confirmModal("Start a new game with " + g.names.join(", ") + "? This clears the current game.", "Start"))) return;
  state.players = g.names.slice(0,4).map(n=>({ id:uid(), name:n }));
  clearScorecardHistory();
  state.rounds = [];
  state.picks = {};
  state.currentEntries = [];
  state.lastScorerId = null;
  state.roundStarterId = null;
  state.hasScoredOnce = false;
  render();
  window.scrollTo({ top:0, behavior:"smooth" });
}
function deleteGroup(id){
  state.groups = state.groups.filter(g=>g.id!==id);
  render();
}

function editScore(roundIdx, id, val){
  const v = Math.round(Number(val)||0);
  clearScorecardHistory();
  const hasBonus = state.rounds[roundIdx].lowestDominoIds?.includes(id);
  state.rounds[roundIdx].scores[id] = v + (hasBonus?1:0);
  if(state.rounds[roundIdx].raw) state.rounds[roundIdx].raw[id] = v;
  if(state.rounds[roundIdx].entries) state.rounds[roundIdx].entries[id] = [v];
  render();
}
function editScoreEntry(roundIdx,entryIdx,val){
  const round = state.rounds[roundIdx];
  const entry = round?.turns?.[entryIdx];
  if(!entry) return;
  const score = Math.round(Number(val)||0);
  clearScorecardHistory();
  entry.score = score;
  const baseScore = round.turns
    .filter(turn=>turn.playerId===entry.playerId)
    .reduce((sum,turn)=>sum+Number(turn.score||0),0);
  round.raw[entry.playerId] = baseScore;
  round.scores[entry.playerId] = baseScore + (round.lowestDominoIds?.includes(entry.playerId)?1:0);
  render();
}
function editCurrentScoreEntry(entryIdx,val){
  const entry = state.currentEntries[entryIdx];
  if(!entry) return;
  const score = Math.round(Number(val)||0);
  clearScorecardHistory();
  entry.score = score;
  const playerPicks = getPicks(entry.playerId).cards;
  playerPicks[entry.playerEntryIndex] = score;
  render();
}
async function deleteRound(idx){
  if(!(await confirmModal("Delete round "+(idx+1)+"?", "Delete"))) return;
  clearScorecardHistory();
  state.rounds.splice(idx,1);
  render();
}
async function newGame(){
  const choice = await confirmModal(
    "Start a new game? Keep the current players or clear the roster and add new players.",
    "Keep Players",
    "New Players"
  );
  if(!choice) return;
  clearScorecardHistory();
  if(choice === "alternate") state.players = [];
  state.rounds = [];
  state.picks = {};
  state.currentEntries = [];
  state.lastScorerId = null;
  state.roundStarterId = null;
  state.hasScoredOnce = false;
  render();
}

/* custom confirm — native confirm() is blocked/suppressed by some browsers (e.g. Brave) */
function confirmModal(message, okLabel, alternateLabel){
  return new Promise(resolve=>{
    const back = document.getElementById("modalBack");
    const msg = document.getElementById("modalMsg");
    const ok = document.getElementById("modalOk");
    const cancel = document.getElementById("modalCancel");
    const alternate = document.getElementById("modalAlternate");
    msg.textContent = message;
    ok.textContent = okLabel || "OK";
    alternate.textContent = alternateLabel || "";
    alternate.hidden = !alternateLabel;
    back.classList.add("show");
    function done(result){
      back.classList.remove("show");
      ok.onclick = cancel.onclick = alternate.onclick = back.onclick = null;
      resolve(result);
    }
    ok.onclick = ()=> done(true);
    cancel.onclick = ()=> done(false);
    alternate.onclick = ()=> done("alternate");
    back.onclick = e=>{ if(e.target === back) done(false); };
  });
}

function openLowestDominoDialog(){
  if(state.players.length === 0) return;
  const back = document.getElementById("lowestDominoBack");
  const choices = document.getElementById("lowestDominoPlayers");
  const confirmButton = document.getElementById("confirmLowestDomino");
  choices.innerHTML = state.players.map(pl=>
    `<label class="lowest-domino-option"><input type="checkbox" value="${escapeHtml(pl.id)}"><span>${escapeHtml(pl.name)}</span></label>`
  ).join("");
  choices.querySelectorAll('input[type="checkbox"]').forEach(input=>{ input.checked = false; });
  confirmButton.disabled = true;
  back.hidden = false;
  back.classList.add("show");
  choices.querySelector("input")?.focus();
}
function closeLowestDominoDialog(){
  const back = document.getElementById("lowestDominoBack");
  back.classList.remove("show");
  back.hidden = true;
}
function confirmLowestDominoRound(){
  const selectedIds = [...document.querySelectorAll("#lowestDominoPlayers input:checked")]
    .map(input=>input.value);
  if(selectedIds.length === 0) return;
  if(localStorage.getItem(SPEAK_PLAYER_NAME_KEY) !== "false" && "speechSynthesis" in window){
    const selectedNames = selectedIds
      .map(id=>state.players.find(player=>player.id===id)?.name)
      .filter(Boolean);
    if(selectedNames.length){
      window.speechSynthesis.cancel();
      const announcement = configureSpeechUtterance(new SpeechSynthesisUtterance(`${selectedNames.join(", ")}, one for his nob`));
      announcement.onend = ()=>{
        announceNextRoundStart();
      };
      window.speechSynthesis.speak(announcement);
    }
  }
  closeLowestDominoDialog();
  commitRound(selectedIds);
}

function escapeHtml(s){ return String(s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* ---------- appearance ---------- */
function setTheme(theme){
  const selected = theme === "dark" ? "dark" : "light";
  document.body.dataset.theme = selected;
  localStorage.setItem(THEME_KEY, selected);
  document.querySelectorAll("[data-theme-choice]").forEach(button=>{
    const active = button.dataset.themeChoice === selected;
    button.classList.toggle("selected", active);
    button.setAttribute("aria-pressed", String(active));
  });
  document.querySelector('meta[name="theme-color"]').content = selected === "dark" ? "#191b1f" : "#ffffff";
}

function setGameType(gameType){
  if(state.hasScoredOnce) return;
  state.gameType = gameType === "team" ? "team" : "individual";
  updateGameTypeControls();
  save();
  if(typeof render === "function") render();
}
function updateGameTypeControls(){
  document.querySelectorAll("[data-game-type]").forEach(button=>{
    const active = button.dataset.gameType === state.gameType;
    button.classList.toggle("selected", active);
    button.setAttribute("aria-pressed", String(active));
    button.disabled = state.hasScoredOnce;
  });
}

/* ---------- wire up ---------- */
document.getElementById("addPlayerBtn").onclick = addPlayer;
document.getElementById("newPlayerName").addEventListener("keydown", e=>{ if(e.key==="Enter") addPlayer(); });
document.getElementById("newGameBtn").onclick = newGame;
document.getElementById("returnToScoreboard").onclick = returnToScoreboard;
document.getElementById("scorecardUndo").onclick = undoScorecardAction;
document.getElementById("scorecardRedo").onclick = redoScorecardAction;
document.getElementById("endRoundBtn").onclick = openLowestDominoDialog;
document.getElementById("cancelLowestDomino").onclick = closeLowestDominoDialog;
document.getElementById("confirmLowestDomino").onclick = confirmLowestDominoRound;
document.getElementById("continueFirstOut").onclick = continueAfterFirstOut;
document.querySelectorAll(".tile-collapse-toggle").forEach(button=>{
  button.addEventListener("click",()=>{
    const panel = document.getElementById(button.dataset.collapseTarget);
    if(!panel) return;
    const expanded = button.getAttribute("aria-expanded") !== "true";
    panel.hidden = !expanded;
    button.setAttribute("aria-expanded",String(expanded));
    button.textContent = expanded ? "−" : "+";
    const action = expanded ? "Collapse" : "Expand";
    button.setAttribute("aria-label",`${action} ${button.dataset.tileName}`);
    button.title = `${action} ${button.dataset.tileName}`;
  });
});
document.getElementById("lowestDominoPlayers").addEventListener("change", event=>{
  if(event.target.matches('input[type="checkbox"]')){
    document.getElementById("confirmLowestDomino").disabled =
      !document.querySelector("#lowestDominoPlayers input:checked");
  }
});
document.getElementById("lowestDominoBack").addEventListener("click",event=>{
  if(event.target.id === "lowestDominoBack") closeLowestDominoDialog();
});
const targetLbl = document.getElementById("targetLbl");
const pointsToWinInput = document.getElementById("pointsToWinInput");
function updateTargetDisplay(){
  targetLbl.textContent = TARGET;
  pointsToWinInput.value = TARGET;
  document.querySelector(".target").firstChild.textContent = "Target ";
}
updateTargetDisplay();
pointsToWinInput.addEventListener("change", ()=>{
  const newTarget = Number(pointsToWinInput.value);
  if(!Number.isSafeInteger(newTarget) || newTarget < 1){
    pointsToWinInput.value = TARGET;
    return;
  }
  TARGET = newTarget;
  localStorage.setItem(TARGET_KEY, String(TARGET));
  updateTargetDisplay();
  render();
});
const roundEntryEl = document.getElementById("roundEntry");
roundEntryEl.addEventListener("pointerdown", handlePlayerPointerDown);
roundEntryEl.addEventListener("pointermove", handlePlayerPointerMove);
roundEntryEl.addEventListener("pointerup", handlePlayerPointerUp);
roundEntryEl.addEventListener("pointercancel", clearPlayerDrag);
roundEntryEl.addEventListener("keydown", handlePlayerHandleKeydown);
setTheme(localStorage.getItem(THEME_KEY) || "light");
const speakPlayerNameInput = document.getElementById("speakPlayerNameInput");
speakPlayerNameInput.checked = localStorage.getItem(SPEAK_PLAYER_NAME_KEY) !== "false";
speakPlayerNameInput.addEventListener("change",()=>{
  localStorage.setItem(SPEAK_PLAYER_NAME_KEY,String(speakPlayerNameInput.checked));
  if(!speakPlayerNameInput.checked && "speechSynthesis" in window) window.speechSynthesis.cancel();
});
const speechVoiceSelect = document.getElementById("speechVoiceSelect");
function refreshSpeechVoiceOptions(){
  const savedVoiceKey = localStorage.getItem(SPEECH_VOICE_KEY) || "auto";
  const voices = availableSpeechVoices();
  speechVoiceSelect.replaceChildren(new Option("Automatic (British voice)","auto"));
  voices.forEach(voice=>{
    speechVoiceSelect.add(new Option(`${voice.name} (${voice.lang})`,speechVoiceKey(voice)));
  });
  if(savedVoiceKey !== "auto" && ![...speechVoiceSelect.options].some(option=>option.value===savedVoiceKey)){
    speechVoiceSelect.add(new Option("Saved voice unavailable",savedVoiceKey));
  }
  speechVoiceSelect.value = savedVoiceKey;
  speechVoiceSelect.disabled = !("speechSynthesis" in window);
}
speechVoiceSelect.addEventListener("change",()=>localStorage.setItem(SPEECH_VOICE_KEY,speechVoiceSelect.value));
refreshSpeechVoiceOptions();
if("speechSynthesis" in window) window.speechSynthesis.addEventListener?.("voiceschanged",refreshSpeechVoiceOptions);
document.querySelectorAll("[data-theme-choice]").forEach(button=>{
  button.addEventListener("click", ()=>setTheme(button.dataset.themeChoice));
});
document.querySelectorAll("[data-game-type]").forEach(button=>{
  button.addEventListener("click", ()=>setGameType(button.dataset.gameType));
});
setGameType(state.gameType);
document.getElementById("instructionsLink").addEventListener("click", ()=>{
  document.getElementById("settingsMenu").open = false;
});
document.getElementById("refreshApp").addEventListener("click", ()=>window.location.reload());
document.getElementById("settingsClose").addEventListener("click", ()=>{
  document.getElementById("settingsMenu").open = false;
  document.querySelector("#settingsMenu summary").focus();
});

/* ---------- block pinch / double-tap / ctrl-wheel page zoom ---------- */
document.addEventListener("gesturestart",  e=>e.preventDefault());
document.addEventListener("gesturechange", e=>e.preventDefault());
document.addEventListener("gestureend",    e=>e.preventDefault());
document.addEventListener("dblclick", e=>e.preventDefault());
document.addEventListener("touchmove", e=>{ if(e.touches.length > 1) e.preventDefault(); }, {passive:false});
document.addEventListener("wheel", e=>{ if(e.ctrlKey) e.preventDefault(); }, {passive:false});
window.addEventListener("keydown", e=>{
  const dialog = document.getElementById("lowestDominoBack");
  if(!dialog || dialog.hidden) return;

  // While choosing lowest-domino players, keep every key inside this dialog.
  e.preventDefault();
  e.stopImmediatePropagation();
  const choices = [...dialog.querySelectorAll("#lowestDominoPlayers input[type='checkbox']")];
  if(["ArrowDown", "ArrowUp", "+", "-"].includes(e.key)){
    const moveDown = e.key === "ArrowDown" || e.key === "-";
    const current = choices.indexOf(document.activeElement);
    const next = current < 0
      ? (moveDown ? 0 : choices.length - 1)
      : (current + (moveDown ? 1 : -1) + choices.length) % choices.length;
    choices[next]?.focus();
  } else if(e.key === "*"){
    const current = choices.indexOf(document.activeElement);
    if(current >= 0) choices[current].click();
  } else if(e.key === "Enter"){
    document.getElementById("confirmLowestDomino").click();
  } else if(e.key === "Backspace"){
    document.getElementById("cancelLowestDomino").click();
  }
}, true);
window.addEventListener("keydown", e=>{
  const firstOutDialogOpen = !document.getElementById("firstOutBackdrop")?.hidden;
  if(firstOutDialogOpen){
    e.preventDefault();
    e.stopImmediatePropagation();
    if(e.key === "Enter" || e.key === "Return" || e.key === " "){
      document.getElementById("continueFirstOut").click();
    } else if(e.key === "Tab"){
      document.getElementById("continueFirstOut").focus();
    }
    return;
  }
  const resultsDialogOpen = !document.getElementById("resultsBackdrop")?.hidden;
  if(resultsDialogOpen && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat){
    if(e.key === "Enter" || e.key === "Return"){
      e.preventDefault();
      document.getElementById("returnToScoreboard").click();
      return;
    }
    if(e.key === "/"){
      e.preventDefault();
      window.location.href = "graph.html";
      return;
    }
  }

  if(e.key === "/" && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat){
    const target = e.target;
    const isTextEntry = target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable='true']");
    const settingsOpen = document.getElementById("settingsMenu")?.open;
    const dialogOpen = !document.getElementById("lowestDominoBack")?.hidden || !document.getElementById("resultsBackdrop")?.hidden;
    if(!isTextEntry && !settingsOpen && !dialogOpen){
      e.preventDefault();
      window.location.href = "graph.html";
      return;
    }
  }

  if(e.key === "Escape" && !e.defaultPrevented){
    const settingsOpen = document.getElementById("settingsMenu")?.open;
    const dialogOpen = !document.getElementById("lowestDominoBack")?.hidden || !document.getElementById("resultsBackdrop")?.hidden;
    if(!settingsOpen && !dialogOpen){
      e.preventDefault();
      window.location.href = "graph.html";
      return;
    }
  }

  if((e.ctrlKey||e.metaKey) && ["+","-","=","0"].includes(e.key)) e.preventDefault();

  if((e.key === "+" || e.key === "-") && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey){
    const target = e.target;
    const isTextEntry = target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable='true']");
    const settingsOpen = document.getElementById("settingsMenu")?.open;
    const dialogOpen = !document.getElementById("lowestDominoBack")?.hidden || !document.getElementById("resultsBackdrop")?.hidden;
    if(!isTextEntry && !settingsOpen && !dialogOpen){
      e.preventDefault();
      window.scrollBy({top:(e.key === "+" ? 1 : -1) * Math.round(window.innerHeight * 0.8), behavior:"smooth"});
      return;
    }
  }

  if(e.key === "Clear" && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat){
    const target = e.target;
    const isTextEntry = target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable='true']");
    const settingsOpen = document.getElementById("settingsMenu")?.open;
    const dialogOpen = !document.getElementById("lowestDominoBack")?.hidden || !document.getElementById("resultsBackdrop")?.hidden;
    const endRoundButton = document.getElementById("endRoundBtn");
    if(!isTextEntry && !settingsOpen && !dialogOpen && endRoundButton && !endRoundButton.hidden && !endRoundButton.disabled){
      e.preventDefault();
      endRoundButton.click();
      return;
    }
  }

  if(e.key === "Backspace" && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat){
    const target = e.target;
    const isTextEntry = target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable='true']");
    const undoButton = document.getElementById("scorecardUndo");
    if(!isTextEntry && undoButton && !undoButton.disabled){
      e.preventDefault();
      undoButton.click();
      return;
    }
  }

  // Bluetooth keyboards send ordinary keyboard events. Route digits to their
  // matching score pad and period to Pass, leaving unmatched keys alone.
  if(document.getElementById("settingsMenu")?.open || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat || (!/^\d$/.test(e.key) && e.key !== ".")) return;
  const enabledScoreButtons = [...document.querySelectorAll("#roundEntry .score-pad-btn:not(:disabled)")];
  const scoreButton = e.key === "."
    ? enabledScoreButtons.find(button=>button.classList.contains("score-pad-pass"))
    : enabledScoreButtons.find(button=>button.textContent.trim() === e.key);
  if(!scoreButton) return;
  e.preventDefault();
  scoreButton.click();
}, true);

const leaderboardZoomButton = document.getElementById("leaderboardZoom");
function setLeaderboardZoom(zoomed){
  const standings = document.getElementById("standings");
  standings.classList.toggle("leaderboard-zoomed",zoomed);
  leaderboardZoomButton.classList.toggle("is-zoomed",zoomed);
  leaderboardZoomButton.setAttribute("aria-pressed",String(zoomed));
  leaderboardZoomButton.setAttribute("aria-label",zoomed ? "Zoom back to normal leaderboard text" : "Zoom in on leaderboard text");
  leaderboardZoomButton.title = zoomed ? "Zoom back to normal size" : "Zoom in on leaderboard text";
}
setLeaderboardZoom(localStorage.getItem(LEADERBOARD_ZOOM_KEY) === "true");
leaderboardZoomButton?.addEventListener("click",()=>{
  const zoomed = !document.getElementById("standings").classList.contains("leaderboard-zoomed");
  localStorage.setItem(LEADERBOARD_ZOOM_KEY,String(zoomed));
  setLeaderboardZoom(zoomed);
});

render();

