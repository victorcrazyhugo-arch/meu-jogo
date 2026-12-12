// Left to Die — servidor de salas (etapa 4: jogadores, chat, mundo da sala, carros e itens no chão).
// Retransmite o estado de cada jogador e guarda em memória o mundo de cada sala (portas, baús e carros),
// para quem entrar depois receber tudo igual. Nada vai para disco: se o servidor reiniciar,
// o primeiro jogador que voltar reenvia o que tem salvo.
// Itens no chão (largados, troncos, peixes) também ficam na sala. Dois jogadores pegando o mesmo item ao
// mesmo tempo (do chão ou de um baú): vale quem chegou primeiro ao servidor; o outro recebe 'lost' e o item
// sai do inventário dele (sem duplicar).
// Uso: PORT=8080 node server.js
import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT) || 8080;
const MAX_ROOM_PLAYERS = Number(process.env.MAX_ROOM_PLAYERS) || 16;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 300;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 600;
const MAX_STATE_BYTES = 4096;
const MAX_REVS = 40, MAX_REV_BYTES = 60 * 1024;   // zumbis de jogadores mortos guardados por sala
// Corpo de jogador (morto por outro jogador, ou o zumbi dele depois de morto) some 1 h depois, com os itens.
const CORPSE_MS = Math.max(1000, Number(process.env.CORPSE_MS) || 60 * 60 * 1000), MAX_REV_GONE = 500;
const MAX_CARS = 160, MAX_CAR_BYTES = 8 * 1024;    // carros e carretas parados (posição, combustível, peças)
const MAX_PROFILE_BYTES = 96 * 1024;
const MAX_WORLD_BYTES = 400 * 1024;   // uma mensagem de mundo (semente de portas, baú grande)
// v37: o mapa ganhou 44 casas (800 baús, 514 portas, 619 janelas), então os tetos subiram junto
const MAX_DOORS = 16000, MAX_CONTAINERS = 9000, MAX_CONTAINER_ITEMS = 240, MAX_DEAD_ZOMBIES = 60000;
const MAX_GROUND = 6000, MAX_GROUND_FLOOR = 1500, MAX_GROUND_BYTES = 2000;   // itens no chão: os que estão no chão e os que já foram pegos
const RACE_MS = 60000;   // quem pegou um item há menos de 1 minuto: outro que pegar o mesmo item perde a disputa
const WORLD_KEEP_MS = 6 * 60 * 60 * 1000;   // sala vazia mantém o mundo por 6 horas
const MAX_CHAT_CHARS = 200;
// Semana da sala: a cada 7 dias reais (virada na segunda-feira, 0h de Brasília) os aparelhos fazem parte do loot
// reaparecer. O servidor só marca a virada, avisa quem está na sala e guarda se algum aparelho já fez a reposição
// desta semana (quem chega depois recebe os móveis prontos e não repete).
const WEEK_MS = 604800000, WEEK_OFFSET = 356400000, WEEK_TEST = process.env.WEEK_TEST === '1';   // WEEK_TEST: só nos testes automáticos
// WEEK_EXTRA: reposições fora de hora. Cada vez que este número sobe (aqui ou na variável WEEK_EXTRA do Render)
// a sala oficial ganha uma reposição na hora, sem mudar a virada normal de segunda-feira.
// 1 = reposição extra pedida pelo dono do jogo em 25/11/2026.
const WEEK_EXTRA = Number.isInteger(Number(process.env.WEEK_EXTRA)) && process.env.WEEK_EXTRA !== undefined && process.env.WEEK_EXTRA !== '' ? Number(process.env.WEEK_EXTRA) : 1;
let weekShift = 0;
const weekNow = () => Math.floor((Date.now() - WEEK_OFFSET) / WEEK_MS) + WEEK_EXTRA + weekShift;
// Peças trocáveis de um carro. Sem registro na sala, vale a peça de fábrica.
const PART_SLOTS = ['sparkPlug', 'battery', 'radiator', 'tireFrontLeft', 'tireFrontRight', 'tireRearLeft', 'tireRearRight', 'suspensionFrontLeft', 'suspensionFrontRight', 'suspensionRearLeft', 'suspensionRearRight'];
const partOf = (record, slot) => (isObject(record.mechanicalParts) && Object.hasOwn(record.mechanicalParts, slot) ? record.mechanicalParts[slot] : 'vehicle-part:' + record.id + ':' + slot);
const MAX_RTC_BYTES = 16 * 1024;   // combinação da conexão de voz entre dois jogadores
const RTC_RANGE = 160;             // metros: só jogadores próximos combinam conexão de voz
// Servidores de apoio da conexão de voz (opcional): ICE_SERVERS='[{"urls":"turn:...","username":"...","credential":"..."}]'
const ICE_SERVERS = (() => { try { const list = JSON.parse(process.env.ICE_SERVERS || 'null'); return Array.isArray(list) && list.length ? list.slice(0, 6) : null; } catch { return null; } })();
const RATE_PER_SECOND = 90;      // mensagens por segundo por conexão
const BYTE_RATE = 1.5 * 1024 * 1024;   // volume de dados por segundo por conexão (anti-amplificação)
const CHAT_COOLDOWN_MS = 600, HELLO_COOLDOWN_MS = 750, PROFILE_COOLDOWN_MS = 350;   // anti-spam por conexão
const IDLE_MS = 45000;           // sem mensagens => desconecta
const PROTOCOL = 1;

// ---------- v43: combate entre jogadores e vida controlados pelo servidor ----------
// A vida de cada jogador da sala fica guardada aqui. O aparelho avisa a vida dele a cada estado: queda de vida
// (zumbi, sangramento, fome) é aceita na hora; subida só até o ritmo máximo da cura natural do jogo (~5 de vida
// por minuto, com comida, sono e o traço de cura rápida), com folga. Acerto entre jogadores é um pedido: o servidor
// confere a arma na mão, a distância, o ritmo de tiro da arma e sorteia o acerto (tiro) com as mesmas regras do
// jogo; o dano é calculado aqui (com o colete de quem leva) e só então avisado à sala. Vida zerada aqui = morto
// para todos, mesmo que o aparelho diga outra coisa, até renascer.
// <pvp43-tabela>
// Gerado por src/gerar_pvp43_servidor.mjs a partir das regras do jogo. Não editar à mão.
const PVP43 = {"maxXp":1000,"aim":{"closeRange":5,"noviceClose":0.85,"noviceFar":0.1,"expertClose":0.95,"expertFar":0.75,"shotsPerXP":10},"fire":{"c137":{"r":110,"d":90,"fi":1500},"mosin":{"r":160,"d":130,"fi":2200},"svd":{"r":120,"d":95,"fi":650},"sks":{"r":85,"d":70,"fi":550},"ak74":{"r":75,"d":48,"fi":92},"mpg5":{"r":28,"d":32,"fi":110},"m16":{"r":40,"d":42,"fi":95},"berett":{"r":22,"d":34,"fi":340},"pistol":{"r":15,"d":28,"fi":400},"rsmith38":{"r":15,"d":34,"fi":480},"revolver":{"r":15,"d":38,"fi":480},"shotgun":{"r":9,"d":140,"fi":1350},"doublebarrel":{"r":9,"d":180,"fi":700}},"melee":{"hatchet":{"r":1.35,"raw":[46,46,62],"pvp":[20,20,24]},"baton":{"r":1.4,"raw":[35,35,47],"pvp":[17,17,21]},"hammer":{"r":1.18,"raw":[28,28,38],"pvp":[14,14,17]},"wrench":{"r":1.2,"raw":[31,31,42],"pvp":[15,15,18]},"screwdriver":{"r":1,"raw":[18,18,24],"pvp":[11,11,13]},"bat":{"r":1.65,"raw":[32,32,43],"pvp":[16,16,18]},"bat_nails":{"r":1.65,"raw":[42,42,57],"pvp":[19,19,23]},"axe":{"r":1.65,"raw":[54,54,73],"pvp":[22,22,25]},"fire_axe":{"r":1.65,"raw":[68,68,92],"pvp":[25,25,28]},"shovel":{"r":1.75,"raw":[44,44,59],"pvp":[20,20,23]},"hoe":{"r":1.95,"raw":[41,41,55],"pvp":[19,19,22]},"handsaw":{"r":1.3,"raw":[34,34,46],"pvp":[16,16,19]},"cleaver":{"r":1.1,"raw":[33,33,45],"pvp":[16,16,19]},"scissors":{"r":0.98,"raw":[15,15,20],"pvp":[9,9,12]},"knife":{"r":1.05,"raw":[24,24,32],"pvp":[13,13,16]},"military_knife":{"r":1.05,"raw":[36,36,49],"pvp":[18,18,21]},"crowbar":{"r":1.5,"raw":[38,38,51],"pvp":[18,18,21]},"machete":{"r":1.6,"raw":[46,46,62],"pvp":[20,20,24]},"rollingpin":{"r":1.15,"raw":[12,12,16],"pvp":[8,8,10]},"fryingpan":{"r":1.18,"raw":[16,16,22],"pvp":[10,10,12]}},"vests":{"police_vest":"policeVest","military_vest":"militaryVest","tactical_vest_black":"militaryVest"},"scopes":{"scope2x43":{"range":1.15,"hit":0.1},"scope4x43":{"range":1.35,"hit":0.2},"scope8x43":{"range":1.6,"hit":0.3}},"scopeFits":{"sks":["scope2x43","scope4x43","scope8x43"],"c137":["scope2x43","scope4x43","scope8x43"],"mosin":["scope2x43","scope4x43","scope8x43"],"m16":["scope2x43","scope4x43"],"ak74":["scope2x43","scope4x43"]},"killRange":{"shotgun":6,"doublebarrel":7,"m16":12,"svd":70,"c137":70,"sks":30,"mosin":90,"ak74":16},"farDamage":{"shotgun":55,"doublebarrel":60,"m16":40,"svd":75,"c137":75,"sks":62,"mosin":85,"ak74":46},"vestShot":{"policeVest":0.5,"militaryVest":0.7},"vestPierce":{"svd":0.4,"c137":0.4,"sks":0.5,"mosin":0.3,"m16":0.7,"ak74":0.62,"shotgun":0.7,"doublebarrel":0.7}};
// </pvp43-tabela>
const PVP_HEAL_CAP = 10, PVP_HEAL_RATE = 0.2;   // reserva de 10 de vida e +0,2 por segundo (a cura natural máxima é ~0,09/s)
const PVP_MARK_MS = 6 * 60000;
// sair e entrar de novo não enche a vida: a vida de quem saiu fica guardada pelo aparelho (cid) por 10 minutos
const pvpLeft = new Map(), PVP_LEFT_MS = 10 * 60000;                   // morrer até 6 min depois de ser ferido por um jogador conta como morte por PvP
const pvpClamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pvpRange = (w, mk, sc) => (PVP43.fire[w]?.r ?? 9) * (mk ? 1.3 : 1) * (sc ? PVP43.scopes[sc].range : 1);
function pvpHitChance(xp, dist, w, mk, drunk, sc) {
  const A = PVP43.aim; if (!PVP43.fire[w] || !(dist >= 0)) return 0;
  const progress = pvpClamp(Math.floor(xp), 0, PVP43.maxXp) / PVP43.maxXp;
  const base = mk ? .90 : A.noviceClose, near = base + (A.expertClose - base) * progress;
  const baseFar = mk ? .35 : A.noviceFar, far = baseFar + (A.expertFar - baseFar) * progress;
  const range = pvpRange(w, mk, sc), guaranteed = Math.min(range * .5, 2 + 2 * progress + (mk ? .5 : 0));
  let c;
  if (dist <= guaranteed) c = 1;
  else if (dist < A.closeRange) c = 1 - (1 - near) * (dist - guaranteed) / (A.closeRange - guaranteed);
  else {
    const falloff = pvpClamp((dist - A.closeRange) / Math.max(.001, range - A.closeRange), 0, 1), s = sc ? PVP43.scopes[sc] : null;
    const n2 = s ? near + (1 - near) * s.hit * .5 : near, f2 = s ? far + (1 - far) * s.hit : far; c = n2 + (f2 - n2) * falloff;
  }
  const L = pvpClamp(drunk | 0, 0, 4); return L ? Math.min(c, L >= 2 ? .9 : 1) * Math.max(.3, 1 - .15 * L) : c;
}
const pvpItem = (p, id) => Array.isArray(p.profile?.items) ? p.profile.items.find(i => i && String(i.id) === String(id) && !i.consumed) : null;
function pvpScope(p, w) { const t = pvpItem(p, p.state?.hd)?.scope43?.type; return t && PVP43.scopes[t] && (PVP43.scopeFits[w] || []).includes(t) ? t : null; }
function pvpVest(p) { const id = p.profile?.equipment?.vest; if (id == null) return null; const it = pvpItem(p, id); return PVP43.vests[it?.weaponId ?? it?.type] || null; }
function pvpFireDamage(w, dist) {
  if (Object.hasOwn(PVP43.killRange, w)) {
    const kill = PVP43.killRange[w]; if (dist <= kill) return { kill: true, damage: 100 };
    const spread = w === 'shotgun' || w === 'doublebarrel';
    return { kill: false, damage: Math.round(PVP43.farDamage[w] * (spread ? Math.max(.35, 1 - (dist - kill) / 8) : 1)) };
  }
  return { kill: false, damage: Math.round(pvpClamp(PVP43.fire[w]?.d ?? 30, 5, 45)) };
}
function pvpDeathNotice(room, victim, how, by, w) {
  broadcast(room, { t: 'death', v: victim.id, name: victim.name, by: by ? by.id : '', bn: by ? by.name : '', w: w || '', how });
}
// Vida informada pelo aparelho -> vida guardada aqui (e a que os outros recebem).
function pvpLedger(room, player, d, time) {
  const rep = pvpClamp(Math.round(Number(d.hp)), 0, 100), rs = d.rs | 0;
  // renasceu: morto aqui e o aparelho volta com vida, com o contador de mortes trocado ou depois de ficar
  // pelo menos 4 s mostrando morto (personagem novo). Morrer e voltar na hora não enche a vida.
  const revive = !(player.hpL > 0) && rep > 0 && (rs !== player.hpRs || (player.zeroSince > 0 && time - player.zeroSince >= 4000));
  if (rep <= 0) { if (!player.zeroSince) player.zeroSince = time; } else player.zeroSince = 0;
  // primeiro aviso, ou renasceu
  if (player.hpL == null || revive || (rs !== player.hpRs && !(player.hpL > 0))) {
    let start = rep;
    const old = player.hpL == null && player.cid ? pvpLeft.get(player.cid) : null;
    if (old) {
      pvpLeft.delete(player.cid);
      // voltou vivo (mesmo contador de mortes): só a cura que daria tempo de ter, com a reserva
      if (old.hp > 0 && old.rs === rs && Date.now() - old.at < PVP_LEFT_MS && !player.admin)
        start = Math.min(rep, old.hp + PVP_HEAL_CAP + (Date.now() - old.at) / 1000 * PVP_HEAL_RATE);
    }
    player.hpL = start; player.hpRs = rs; player.healTok = start < rep ? 0 : PVP_HEAL_CAP; player.healAt = time; player.deadNoted = start <= 0; player.pvpMark = null;
    d.hp = start > 0 ? Math.max(1, Math.round(start)) : 0;
    if (rep > d.hp + 2) { player.hpFixAt = time; send(player.socket, { t: 'hp', hp: d.hp, rs }); }
    return;
  }
  player.hpRs = rs;
  player.healTok = Math.min(PVP_HEAL_CAP, player.healTok + (time - player.healAt) / 1000 * PVP_HEAL_RATE); player.healAt = time;
  if (player.admin) player.hpL = rep;                                     // ADM é imortal (conferido pelo servidor)
  else if (rep < player.hpL) player.hpL = rep;                            // dano de zumbi, sangramento, fome...
  else if (rep > player.hpL && player.hpL > 0) { const g = Math.min(rep - player.hpL, player.healTok); player.hpL += g; player.healTok -= g; }
  d.hp = player.hpL > 0 ? Math.max(1, Math.round(player.hpL)) : 0;
  if (player.hpL <= 0 && !player.deadNoted) {
    player.deadNoted = true;
    const m = player.pvpMark && time - player.pvpMark.at < PVP_MARK_MS && room.get(player.pvpMark.by) ? player.pvpMark : null;
    pvpDeathNotice(room, player, m ? 2 : 0, m ? room.get(m.by) : null, m ? m.w : '');
  }
  // o aparelho diz que tem mais vida do que o servidor aceita: ele é corrigido
  if (!player.admin && rep > d.hp + 2 && time - (player.hpFixAt || 0) > 900) { player.hpFixAt = time; send(player.socket, { t: 'hp', hp: d.hp, rs }); }
}
// Pedido de acerto: {t:'pv', to, w, k: 0 tiro | 1 golpe, d: distância vista por quem atacou, xp, mk, raw, cb}
const pvpWhy = process.env.PVP43_DEBUG ? (r, x) => console.log('[pvp]', r, x === undefined ? '' : JSON.stringify(x)) : () => {};
function pvpClaim(room, player, m, time) {
  pvpWhy('pedido', m);
  const target = room.get(String(m.to)); if (!target || target === player || player.spec || target.spec) return pvpWhy('recusa 1', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});
  const a = player.state, b = target.state, fresh = now() - 3000;
  if (!a || !b || a.veh || b.veh || player.stateAt < fresh || target.stateAt < fresh) return pvpWhy('recusa 2', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});
  if (![a.x, a.z, b.x, b.z].every(Number.isFinite) || !(player.hpL > 0) || !(target.hpL > 0)) return pvpWhy('recusa 3', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});
  const kind = m.k === 1 ? 1 : 0; let w = typeof m.w === 'string' ? m.w.slice(0, 24) : '';
  const held = x => x === a.w || x === player.prevW;                     // arma da mão (agora ou no aviso anterior)
  if (kind === 0) { if (!PVP43.fire[w] || !held(w)) return pvpWhy('recusa 4', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]}); }
  else { if (PVP43.fire[w]) return pvpWhy('recusa 5', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]}); if (!PVP43.melee[w]) w = ''; if (w && !held(w)) return pvpWhy('recusa 6', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]}); }
  const real = Math.hypot(a.x - b.x, a.z - b.z), seen = Number.isFinite(m.d) ? pvpClamp(m.d, 0, 400) : real;
  const dist = Math.max(seen, real - 2.5);                                // atraso da rede: até 2,5 m de diferença
  const mk = m.mk === 1 || m.mk === true, sc = kind === 0 ? pvpScope(player, w) : null;
  // ritmo: tiro no ritmo da arma (com folga para o atraso); golpe no máximo um a cada 0,28 s
  if (kind === 0) {
    const fi = Math.max(60, PVP43.fire[w].fi * .8);
    player.fireTok = Math.min(2, (player.fireTok ?? 2) + (time - (player.fireAt || time)) / fi); player.fireAt = time;
    if (player.fireTok < 1) return pvpWhy('recusa 7', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]}); player.fireTok -= 1;
    if (dist > pvpRange(w, mk, sc) + 3) return pvpWhy('recusa 8', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});
  } else {
    if (time - (player.meleeAt || 0) < 280) return pvpWhy('recusa 9', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]}); player.meleeAt = time;
    if (dist > (PVP43.melee[w]?.r ?? 1.2) + 2.2) return pvpWhy('recusa 10', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});
  }
  if (target.admin) return pvpWhy('recusa 11', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});                                               // ADM é imortal
  let dmg, kill = false, armor = 0, big;
  if (kind === 0) {
    if (Math.random() >= pvpHitChance(Number(m.xp) || 0, dist, w, mk, a.dk, sc)) return pvpWhy('recusa 12', {w: m.w, a: player.state?.w, pw: player.prevW, hpA: player.hpL, hpB: target?.hpL, st: [now() - (player.stateAt||0), now() - (target?.stateAt||0)]});   // errou
    const r = pvpFireDamage(w, dist), vest = pvpVest(target);
    armor = vest ? PVP43.vestShot[vest] * (PVP43.vestPierce[w] ?? 1) : 0;
    if (armor > 0) dmg = Math.max(1, Math.round((r.kill ? 100 : r.damage) * (1 - armor))); else { dmg = r.damage; kill = r.kill; }
    big = Object.hasOwn(PVP43.killRange, w);
  } else {
    const cb = pvpClamp(m.cb | 0, 0, 2), t = PVP43.melee[w];
    dmg = t ? Math.round(pvpClamp(t.pvp[cb] * pvpClamp((Number(m.raw) || t.raw[cb]) / t.raw[cb], .3, 1), 3, 60)) : 8;
    big = cb === 2;
  }
  target.hpL = kill ? 0 : Math.max(0, target.hpL - dmg);
  target.pvpMark = { by: player.id, w, at: time };
  const len = real || 1, dx = Math.round((b.x - a.x) / len * 100) / 100, dz = Math.round((b.z - a.z) / len * 100) / 100;
  broadcast(room, { t: 'hit', by: player.id, to: target.id, w, k: kind, dmg, kill: target.hpL <= 0 ? 1 : 0, ar: Math.round(armor * 100) / 100, dx, dz, big: big ? 1 : 0 });
  if (target.hpL <= 0 && !target.deadNoted) { target.deadNoted = true; pvpDeathNotice(room, target, 1, player, w); }
}

const started = Date.now();
const now = () => Math.round(performance.now());
const rooms = new Map();         // código -> Map(id -> player)
const worlds = new Map();        // código -> {doors, loot, zdead, revs, cars, touched}
let connections = 0, nextId = 1, relayed = 0;

const cleanRoom = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
const cleanName = value => String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24) || 'Sobrevivente';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---------- ADM (código de ADM do jogo) e banimentos ----------
// O jogo manda o código digitado ('adm'); só quem o servidor confirmar pode ficar no modo espectador (some para
// todos os jogadores, de qualquer versão do jogo: para eles é como se tivesse saído) e banir pelo chat
// (/ban apelido, /unban apelido). Banimento: 15 dias, pelo aparelho e pelo apelido. Errar o código 5 vezes
// bloqueia novas tentativas daquele endereço por 10 minutos. ADMIN_CODE no painel do servidor troca o código.
const ADMIN_CODE = String(process.env.ADMIN_CODE || '0611');
const BAN_MS = 15 * 24 * 60 * 60 * 1000;
const BAN_FILE = process.env.BAN_FILE || new URL('./bans.json', import.meta.url).pathname;
const bans = new Map();            // apelido em minúsculas -> { name, cids: [], until }
const admFails = new Map();        // endereço -> { n, until }
const banKey = name => cleanName(name).toLowerCase();
function liveBans(time = Date.now()) { for (const [key, b] of bans) if (!(b.until > time)) bans.delete(key); return [...bans.values()]; }
function saveBans() { try { fs.writeFileSync(BAN_FILE, JSON.stringify(liveBans())); } catch {} }
function mergeBan(b, time = Date.now()) {
  if (!isObject(b) || typeof b.name !== 'string') return false;
  const until = Math.min(Number(b.until) || 0, time + BAN_MS + 3600000);
  if (!(until > time)) return false;
  const key = banKey(b.name), old = bans.get(key), cids = new Set([...(old?.cids || []), ...(Array.isArray(b.cids) ? b.cids : [])].filter(c => typeof c === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(c)));
  bans.set(key, { name: cleanName(b.name), cids: [...cids].slice(-8), until: Math.max(until, old?.until || 0) });
  return true;
}
function banOf(cid, name, time = Date.now()) {
  const key = banKey(name);
  for (const b of liveBans(time)) if (banKey(b.name) === key || (cid && b.cids.includes(cid))) return b;
  return null;
}
const banMessage = b => 'Você foi banido do servidor até ' + new Date(b.until).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + '.';
try { for (const b of JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'))) mergeBan(b); } catch {}

function send(socket, message) {
  if (socket.readyState === 1 && socket.bufferedAmount < 512 * 1024) socket.send(JSON.stringify(message));
}
function broadcast(room, message, except) {
  const text = JSON.stringify(message);
  for (const player of room.values()) {
    if (player === except) continue;
    // Um cliente travado não pode acumular fila: estados antigos são descartados.
    if (player.socket.readyState === 1 && player.socket.bufferedAmount < 256 * 1024) { player.socket.send(text); relayed++; }
  }
}
// Só a sala oficial tem reposição semanal de loot. As outras salas não recebem "semana" e nunca repõem.
// (Dá para trocar a sala oficial no Render com a variável OFFICIAL_ROOM, sem mexer no jogo.)
const OFFICIAL_ROOM = cleanRoom(process.env.OFFICIAL_ROOM || 'LTDOFICIAL');
// Só existe o servidor oficial: ninguém cria outra sala. (OPEN_ROOMS=1 libera salas à parte, só para os testes.)
const OPEN_ROOMS = process.env.OPEN_ROOMS === '1';
// Mapa mínimo para entrar: a v37 ampliou Cedros, Aurora e Livena. Quem está com o mapa antigo não veria as casas novas
// (atravessaria as paredes delas), então é avisado para atualizar. MIN_MAP=0 desliga a exigência.
const MIN_MAP = Math.max(0, Math.floor(Number(process.env.MIN_MAP ?? 37)) || 0);
// Volta da energia e da água na sala oficial (pedido de 09/12/2026: "volte a água e a energia por 60 dias"). O servidor
// marca o "dia da volta" com o relógio do jogo da sala e manda para os aparelhos, que contam 60 dias do jogo a partir
// dele (cada aparelho aplica cada volta uma vez só e guarda no save). O mundo do servidor fica só na memória: depois de
// reiniciar, ele reaprende o dia com quem já aplicou a volta. Novas voltas só são marcadas até a data de "until".
const UTILITY_RESTORE43 = { id: 1, days: 60, until: Date.parse('2026-12-14T03:00:00Z') };
function utilityRestore43(player, d) {
  if (player.room !== OFFICIAL_ROOM && !OPEN_ROOMS) return;
  const R = UTILITY_RESTORE43, world = worldOf(player.room);
  if (world.ue43 !== undefined) return;
  if (d.ur === R.id && Number.isFinite(d.ue) && d.ue >= 0) world.ue43 = Math.floor(d.ue);          // alguém já aplicou: vale o dia dele
  else if (Date.now() <= R.until && Number.isFinite(d.tm) && d.tm >= 0) world.ue43 = Math.floor(d.tm);   // volta agora
  else return;
  const room = rooms.get(player.room); if (room) broadcast(room, { t: 'ue43', id: R.id, ue: world.ue43, days: R.days }, null);
}
function turnWeek(code) {
  if (code !== OFFICIAL_ROOM) return null;
  const world = worldOf(code), week = weekNow();
  if (world.week !== week) {
    world.week = week; world.refilled = false;
    const room = rooms.get(code); if (room) broadcast(room, { t: 'week', week }, null);
  }
  return week;
}
function worldOf(code) {
  let world = worlds.get(code);
  if (!world) { world = { doors: Object.create(null), doorCount: 0, loot: new Map(), lootGone: new Map(), zdead: new Map(), revs: new Map(), cars: new Map(), ground: new Map(), groundFloor: 0, groundBy: new Map(), revGone: new Map(), touched: Date.now(), week: weekNow() }; worlds.set(code, world); }
  world.touched = Date.now();
  return world;
}
const simple = value => value === null || typeof value === 'boolean' || typeof value === 'number' || (typeof value === 'string' && value.length <= 200);
const goodKey = key => typeof key === 'string' && key.length > 0 && key.length <= 160 && !key.startsWith('__');
const goodItem = item => isObject(item) && item.id != null && String(item.id).length <= 160 && JSON.stringify(item).length <= 4000;
function handleWorld(player, room, message) {
  const world = worldOf(player.room);
  if (message.k === 'door' && (isObject(message.c) || isObject(message.seed))) {
    const seeding = !isObject(message.c), source = seeding ? message.seed : message.c, changed = {};
    let any = false;
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (!goodKey(key) || !(simple(value) || (isObject(value) && JSON.stringify(value).length <= (key.startsWith('obj:') ? 1500 : 400)))) continue;   // obj: caixote, gerador, coletor
      const known = key in world.doors;
      if (seeding && known) continue;                       // semente não troca o que a sala já sabe
      if (!known) { if (world.doorCount >= MAX_DOORS) continue; world.doorCount++; }
      world.doors[key] = value; changed[key] = value; any = true;
    }
    if (any && !seeding) broadcast(room, { t: 'w', k: 'door', c: changed }, player);
  } else if (message.k === 'rev' && Number.isInteger(message.id) && message.id >= 1000000 && message.id < 1e9) {
    // Zumbi de um jogador morto: o registro (aparência, equipamento e itens) fica na sala para quem entrar depois.
    const id = message.id; let entry = world.revs.get(id);
    if (world.revGone.has(id)) { send(player.socket, { t: 'w', k: 'rev', id, gone: 1 }); return; }   // corpo já apagado: o aparelho apaga também
    if (isObject(message.r)) {
      if (entry) return;                                                       // já conhecido
      const text = JSON.stringify(message.r);
      if (text.length > MAX_REV_BYTES || message.r.id !== id || !Array.isArray(message.r.cargo)) return;
      if (world.revs.size >= MAX_REVS) world.revs.delete(world.revs.keys().next().value);   // sai o mais antigo
      entry = { r: message.r, at: Date.now(), dead: null, taken: new Set() }; world.revs.set(id, entry);
      broadcast(room, { t: 'w', k: 'rev', id, r: entry.r, age: 0 }, player);
    } else if (entry && Array.isArray(message.dead) && message.dead.length === 3 && message.dead.every(Number.isFinite)) {
      if (entry.dead) return;                                                   // os itens caem uma vez só
      entry.dead = message.dead.map(v => Math.round(v * 100) / 100); entry.deadAt = Date.now();
      broadcast(room, { t: 'w', k: 'rev', id, dead: entry.dead }, player);
    } else if (entry && Array.isArray(message.take)) {
      const fresh = [];
      for (const item of message.take.slice(0, 120)) { if (typeof item !== 'string' || item.length > 120 || entry.taken.has(item) || entry.taken.size >= 400) continue; entry.taken.add(item); fresh.push(item); }
      if (fresh.length) broadcast(room, { t: 'w', k: 'rev', id, take: fresh }, player);
    }
  } else if (message.k === 'zk' && Array.isArray(message.list)) {
    // Zumbis mortos: guarda a maior geração conhecida de cada um e avisa os outros jogadores.
    const fresh = [];
    for (const entry of message.list.slice(0, 4000)) {
      if (!Array.isArray(entry)) continue;
      const id = entry[0], generation = Number(entry[1]) | 0;
      if (!(typeof id === 'number' ? Number.isFinite(id) : typeof id === 'string' && id.length > 0 && id.length <= 80) || generation < 0) continue;
      const known = world.zdead.get(id);
      if (known !== undefined && known >= generation) continue;
      if (known === undefined && world.zdead.size >= MAX_DEAD_ZOMBIES) continue;
      world.zdead.set(id, generation); fresh.push([id, generation]);
    }
    if (fresh.length && !message.seed) broadcast(room, { t: 'w', k: 'zk', list: fresh }, player);
  } else if (message.k === 'car' && (isObject(message.c) || isObject(message.seed))) {
    // Carros: a semente só entra se a sala ainda não conhece aquele carro (quem chegou primeiro define a frota);
    // uma atualização (carro estacionado, resumo de quem dirige) sempre substitui.
    const seeding = !isObject(message.c), source = seeding ? message.seed : message.c, changed = {}, back = {};
    let any = false, anyBack = false, okay = null, deny = null;
    for (const key of Object.keys(source).slice(0, MAX_CARS)) {
      const value = source[key];
      if (!goodKey(key) || !isObject(value) || value.id !== key || JSON.stringify(value).length > MAX_CAR_BYTES) continue;
      const known = world.cars.has(key);
      if (seeding && known) { back[key] = world.cars.get(key); anyBack = true; continue; }
      if (!known && world.cars.size >= MAX_CARS) continue;
      // Troca de peça: quem manda declara a peça que viu instalada (exp). Se outro jogador já mexeu nela, a troca
      // é recusada e vale o que a sala tem; assim a mesma peça nunca vai para dois inventários.
      if (known && message.pv === 1 && !key.startsWith('tr:')) {
        const old = world.cars.get(key), exp = isObject(message.exp) && isObject(message.exp[key]) ? message.exp[key] : null;
        let fixed = false;
        for (const slot of PART_SLOTS) {
          const declared = !!exp && Object.hasOwn(exp, slot), a = partOf(old, slot), b = partOf(value, slot);
          if (a === b || (declared && exp[slot] === a)) { if (declared) { if (!okay) okay = {}; if (!okay[key]) okay[key] = []; okay[key].push(slot); } continue; }
          if (!isObject(value.mechanicalParts)) value.mechanicalParts = {};
          if (isObject(old.mechanicalParts) && Object.hasOwn(old.mechanicalParts, slot)) value.mechanicalParts[slot] = old.mechanicalParts[slot]; else delete value.mechanicalParts[slot];
          if (isObject(value.condition) && isObject(old.condition) && Number.isFinite(old.condition[slot])) value.condition[slot] = old.condition[slot];
          fixed = true; if (declared) { if (!deny) deny = {}; if (!deny[key]) deny[key] = []; deny[key].push(slot); }
        }
        if (fixed) { back[key] = value; anyBack = true; }
      }
      world.cars.set(key, value); changed[key] = value; any = true;
    }
    if (any) broadcast(room, { t: 'w', k: 'car', c: changed }, player);
    if (anyBack || okay || deny) send(player.socket, { t: 'w', k: 'car', c: back, ...(okay ? { ok: okay } : {}), ...(deny ? { deny } : {}) });   // semente atrasada ou troca de peça: vale o que a sala tem
  } else if (message.k === 'gnd' && Array.isArray(message.ops)) {
    // Itens no chão: [id, registro] = está no chão (posição e dados do item); [id, 0] = alguém pegou.
    // A semente (quem entra) não troca o que a sala já sabe.
    const fresh = [], lost = [], time = Date.now(), seeding = !!message.seed;
    for (const [item, info] of world.groundBy) { if (time - info.at > RACE_MS) world.groundBy.delete(item); else break; }
    for (const op of message.ops.slice(0, 120)) {
      if (!Array.isArray(op) || !goodKey(op[0])) continue;
      const item = op[0], value = op[1], known = world.ground.get(item);
      if (seeding && known !== undefined) continue;
      if (value === 0) {
        if (known === 0) { const info = world.groundBy.get(item); if (!seeding && info && info.by !== player.cid) lost.push(item); continue; }
        if (known === undefined && world.ground.size >= MAX_GROUND) { const old = [...world.ground].find(([, v]) => v === 0); if (!old) continue; world.ground.delete(old[0]); }
        if (known) world.groundFloor--;
        world.ground.delete(item); world.ground.set(item, 0);
        world.groundBy.delete(item); world.groundBy.set(item, { by: player.cid, at: time });
        fresh.push([item, 0]);
      } else if (isObject(value) && Array.isArray(value.position) && value.position.length === 3 && value.position.every(Number.isFinite) && JSON.stringify(value).length <= MAX_GROUND_BYTES) {
        if (!known && world.groundFloor >= MAX_GROUND_FLOOR) continue;
        if (known === undefined && world.ground.size >= MAX_GROUND) { const old = [...world.ground].find(([, v]) => v === 0); if (!old) continue; world.ground.delete(old[0]); }
        if (!known) world.groundFloor++;
        world.ground.set(item, value); world.groundBy.delete(item);
        fresh.push([item, value]);
      }
    }
    if (fresh.length) broadcast(room, { t: 'w', k: 'gnd', ops: fresh }, player);
    if (lost.length) send(player.socket, { t: 'w', k: 'lost', from: 'gnd', items: lost });
  } else if (message.k === 'loot' && goodKey(message.id)) {
    const id = message.id, full = Array.isArray(message.full) ? message.full.filter(goodItem).slice(0, MAX_CONTAINER_ITEMS) : null;
    let list = world.loot.get(id);
    if (!list) {
      if (!full || world.loot.size >= MAX_CONTAINERS) return;
      list = full; world.loot.set(id, list);
    } else if (!message.seed) {
      if (Array.isArray(message.del)) {
        const gone = new Set(message.del.slice(0, MAX_CONTAINER_ITEMS).map(String)), time = Date.now();
        let taken = world.lootGone.get(id); if (!taken) { taken = new Map(); world.lootGone.set(id, taken); if (world.lootGone.size > 400) world.lootGone.delete(world.lootGone.keys().next().value); }
        for (const [item, info] of taken) if (time - info.at > RACE_MS) taken.delete(item);
        const present = new Set(list.map(item => String(item.id))), lost = [];
        // Item que outro jogador tirou deste baú há pouco: quem chegou depois perde a disputa.
        for (const item of gone) { if (present.has(item)) taken.set(item, { by: player.cid, at: time }); else { const info = taken.get(item); if (info && info.by !== player.cid) lost.push(item); } }
        if (lost.length) send(player.socket, { t: 'w', k: 'lost', from: 'loot', id, items: lost });
        list = list.filter(item => !gone.has(String(item.id)));
      }
      if (Array.isArray(message.put)) for (const item of message.put.slice(0, MAX_CONTAINER_ITEMS)) { if (!goodItem(item)) continue; const at = list.findIndex(other => String(other.id) === String(item.id)); if (at >= 0) list[at] = item; else if (list.length < MAX_CONTAINER_ITEMS) list.push(item); }
      world.loot.set(id, list);
    } else return;                                           // semente de baú que a sala já conhece
    broadcast(room, { t: 'w', k: 'loot', id, v: list }, player);
    // Quem enviou só recebe de volta se a junção no servidor deu um resultado diferente do dele.
    if (full && JSON.stringify(full) !== JSON.stringify(list)) send(player.socket, { t: 'w', k: 'loot', id, v: list });
  }
}
// Apaga os corpos de jogadores com mais de 1 h: o registro, o saque do cadáver e os itens que ficaram no chão.
function expireCorpses(code, world, time = Date.now()) {
  const room = rooms.get(code), groundOps = [];
  for (const [id, entry] of world.revs) {
    const since = entry.r?.pvp ? entry.at : entry.deadAt;
    if (!since || time - since <= CORPSE_MS) continue;
    world.revs.delete(id); world.loot.delete('corpse43:' + id); world.lootGone.delete('corpse43:' + id);
    for (const item of Array.isArray(entry.r?.cargo) ? entry.r.cargo : []) {
      const key = item && item.id != null ? String(item.id) : null, known = key && world.ground.get(key);
      if (known) { world.ground.set(key, 0); world.groundFloor--; groundOps.push([key, 0]); }
    }
    world.revGone.set(id, time); if (world.revGone.size > MAX_REV_GONE) world.revGone.delete(world.revGone.keys().next().value);
    if (room) broadcast(room, { t: 'w', k: 'rev', id, gone: 1 }, null);
  }
  if (room && groundOps.length) for (let i = 0; i < groundOps.length; i += 120) broadcast(room, { t: 'w', k: 'gnd', ops: groundOps.slice(i, i + 120) }, null);
}
function leave(player) {
  if (!player.room) return;
  if (player.cid && player.hpL != null) {
    if (pvpLeft.size > 2000) { const cut = Date.now() - PVP_LEFT_MS; for (const [k, v] of pvpLeft) if (v.at < cut) pvpLeft.delete(k); }
    pvpLeft.set(player.cid, { hp: player.hpL, rs: player.hpRs | 0, at: Date.now() });
  }
  player.hpL = null;
  const room = rooms.get(player.room);
  if (room) {
    room.delete(player.id);
    if (room.size) broadcast(room, { t: 'leave', id: player.id });
    else rooms.delete(player.room);
  }
  player.room = null;
}

const server = http.createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };
  if (path === '/health' || path === '/') {
    let players = 0; for (const room of rooms.values()) players += room.size;
    response.writeHead(200, headers);
    response.end(JSON.stringify({ ok: true, service: 'left-to-die-mp', protocol: PROTOCOL, world: 1, rev: 1, car: 1, ground: 1, ack: 1, voice: 1, corpse: Math.round(CORPSE_MS / 60000), official: OFFICIAL_ROOM, onlyOfficial: OPEN_ROOMS ? 0 : 1, map: MIN_MAP, hardened: 1, rooms: rooms.size, worlds: worlds.size, players, uptimeSeconds: Math.round((Date.now() - started) / 1000) }));
    return;
  }
  response.writeHead(404, headers); response.end('{"ok":false}');
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WORLD_BYTES + 1024, perMessageDeflate: false });
server.on('upgrade', (request, socket, head) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path !== '/mp' || connections >= MAX_CONNECTIONS) { socket.destroy(); return; }
  wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
});

wss.on('connection', (socket, request) => {
  connections++;
  const ip = String(request?.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || request?.socket?.remoteAddress || '?';
  const player = { id: null, name: 'Sobrevivente', room: null, socket, state: null, stateAt: 0, profile: null, last: Date.now(), bucket: RATE_PER_SECOND, bucketAt: Date.now(), bytes: BYTE_RATE, bytesAt: Date.now(), lastChat: 0, lastHello: 0, lastProfile: 0, lastPos: null };
  socket._socket?.setNoDelay?.(true);   // sem agrupamento de pacotes: menor latência

  socket.on('message', (data, isBinary) => {
    const time = Date.now();
    player.last = time;
    player.bucket = Math.min(RATE_PER_SECOND, player.bucket + (time - player.bucketAt) / 1000 * RATE_PER_SECOND);
    player.bucketAt = time;
    if (player.bucket < 1) return;      // acima do limite: descarta
    player.bucket -= 1;
    // Volume de dados por segundo: impede que um cliente mande mensagens grandes em rajada (perfil ou
    // mundo de centenas de KB) para forçar o servidor a reenviar isso a todos da sala (amplificação).
    player.bytes = Math.min(BYTE_RATE, player.bytes + (time - player.bytesAt) / 1000 * BYTE_RATE);
    player.bytesAt = time;
    if (player.bytes < data.length) return;
    player.bytes -= data.length;
    if (isBinary) return;
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (!isObject(message)) return;
    // Nenhuma mensagem de um cliente pode derrubar o servidor: erros ao tratá-la são contidos aqui.
    try {

    if (message.t === 'ping') { send(socket, { t: 'pong', c: Number(message.c) || 0, now: now() }); return; }

    if (message.t === 'hello') {
      if (time - player.lastHello < HELLO_COOLDOWN_MS) return;
      player.lastHello = time;
      if (player.room) leave(player);
      if (Number(message.v) !== PROTOCOL) { send(socket, { t: 'err', code: 'version', msg: 'Versão do jogo diferente da versão do servidor.' }); return; }
      if ((Math.floor(Number(message.map)) || 0) < MIN_MAP) { send(socket, { t: 'err', code: 'version', msg: 'O mapa do servidor foi ampliado. Atualize o jogo para a versão mais nova (v' + MIN_MAP + ' ou mais) para entrar.' }); return; }
      const code = cleanRoom(message.room);
      if (!code) { send(socket, { t: 'err', code: 'room', msg: 'Informe o código da sala.' }); return; }
      if (code !== OFFICIAL_ROOM && !OPEN_ROOMS) { send(socket, { t: 'err', code: 'room', msg: 'Agora só existe o servidor oficial ' + OFFICIAL_ROOM + '. Atualize o jogo ou use esse código de sala.' }); return; }
      // Mesmo aparelho entrando de novo (saiu e voltou rápido, ou o app foi fechado sem avisar): a conexão antiga
      // sai na hora, para não ficar um clone parado no servidor até a conexão velha expirar.
      const cid43 = typeof message.cid === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(message.cid) ? message.cid : null;
      const oldRoom43 = cid43 && rooms.get(code);
      if (oldRoom43) for (const other of [...oldRoom43.values()]) {
        if (other === player || other.cid !== cid43) continue;
        leave(other);
        try { send(other.socket, { t: 'err', code: 'replaced', msg: 'Você entrou de novo no servidor por outra conexão.' }); } catch {}
        try { other.socket.terminate(); } catch {}
      }
      let room = rooms.get(code);
      if (!room) {
        if (rooms.size >= MAX_ROOMS) { send(socket, { t: 'err', code: 'busy', msg: 'Servidor cheio. Tente mais tarde.' }); return; }
        room = new Map(); rooms.set(code, room);
      }
      if (room.size >= MAX_ROOM_PLAYERS) { send(socket, { t: 'err', code: 'full', msg: 'O servidor está cheio (' + MAX_ROOM_PLAYERS + ' jogadores). Tente de novo daqui a pouco.' }); return; }
      const banned = banOf(cid43, message.name);
      if (banned) { send(socket, { t: 'err', code: 'banned', until: banned.until, msg: banMessage(banned) }); return; }
      player.id = 'p' + (nextId++).toString(36);
      // Identidade do aparelho (fica igual ao reconectar): usada só para decidir disputas por itens.
      player.cid = typeof message.cid === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(message.cid) ? message.cid : player.id;
      player.name = cleanName(message.name);
      player.room = code; player.state = null; player.profile = null;
      // ADM reconectando já manda o código (e se está no modo espectador): entra escondido, sem aviso de entrada
      player.admin = false; player.spec = false;
      if (typeof message.adm === 'string') {
        const fail = admFails.get(ip);
        if (message.adm === ADMIN_CODE && !(fail && fail.until > time)) player.admin = true;
        else if (message.adm !== ADMIN_CODE) { const f = fail && time - (fail.at || 0) < 600000 ? fail : { n: 0, until: 0 }; f.n++; f.at = time; if (f.n >= 5) f.until = time + 600000; admFails.set(ip, f); }
      }
      player.spec = player.admin && message.spec === 1;
      room.set(player.id, player);
      send(socket, {
        t: 'welcome', id: player.id, room: code, now: now(), adm: player.admin ? 1 : 0, week: turnWeek(code), refilled: worldOf(code).refilled === true, ...(worldOf(code).ue43 !== undefined ? { ue43: { id: UTILITY_RESTORE43.id, ue: worldOf(code).ue43, days: UTILITY_RESTORE43.days } } : {}), max: MAX_ROOM_PLAYERS, caps: ['pvp2', 'world1', 'zk1', 'zm1', 'zh1', 'rev1', 'car1', 'gnd1', 'loot2', 'ack1', 'rtc1', 'carp1', 'week1'], ...(ICE_SERVERS ? { ice: ICE_SERVERS } : {}),
        world: (w => (expireCorpses(code, w), { doors: w.doors, loot: Object.fromEntries(w.loot), zdead: [...w.zdead], revs: [...w.revs].map(([id, v]) => ({ id, r: v.r, age: Date.now() - v.at, dead: v.dead, taken: [...v.taken] })), revGone: [...w.revGone.keys()], cars: Object.fromEntries(w.cars), ground: [...w.ground] }))(worldOf(code)),
        players: [...room.values()].filter(other => other !== player && !other.spec).map(other => ({ id: other.id, name: other.name, p: other.profile, d: other.state, st: other.stateAt })),
      });
      if (!player.spec) broadcast(room, { t: 'join', id: player.id, name: player.name }, player);
      return;
    }

    const room = player.room && rooms.get(player.room);
    if (!room) return;

    if (message.t === 's') {
      if (!isObject(message.d) || data.length > MAX_STATE_BYTES) return;
      if (message.d.spec !== undefined && !(player.admin && message.d.spec === 1)) delete message.d.spec;   // espectador: só ADM
      // Posição precisa ser um número de verdade: lixo (NaN, infinito) não é guardado nem repassado,
      // então um cliente adulterado não consegue aparecer em lugar nenhum no mapa dos outros.
      const _d = message.d;
      if ((_d.x !== undefined && !Number.isFinite(_d.x)) || (_d.z !== undefined && !Number.isFinite(_d.z)) || (_d.h !== undefined && !Number.isFinite(_d.h))) return;
      // Anti-teletransporte: entre dois avisos a posição não pode saltar o impossível. Renascer (muda o
      // contador de mortes) e dirigir (está em veículo) são exceções. Um salto além do limite é "puxado"
      // de volta ao passo máximo, então um cliente adulterado não se teletransporta na frente dos outros
      // (e nenhum jogador honesto é afetado, pois nunca chega perto do limite).
      const prev = player.lastPos;
      // renascer só conta depois de morrer de verdade (vida zerada aqui no servidor): trocar o contador de mortes
      // estando vivo não libera teletransporte nem devolve a vida
      const reborn = (_d.rs | 0) !== prev?.rs && !(player.hpL > 0);
      if (prev && Number.isFinite(_d.x) && Number.isFinite(_d.z) && !reborn && !_d.veh && !prev.veh) {
        const dt = Math.max(0.05, (time - prev.t) / 1000), limit = 20 * dt + 5;
        const dx = _d.x - prev.x, dz = _d.z - prev.z, dist = Math.hypot(dx, dz);
        if (dist > limit) { const k = limit / dist; message.d = { ..._d, x: prev.x + dx * k, z: prev.z + dz * k }; }
      }
      const _sx = message.d.x, _sz = message.d.z;
      player.lastPos = (Number.isFinite(_sx) && Number.isFinite(_sz)) ? { x: _sx, z: _sz, rs: message.d.rs | 0, veh: !!message.d.veh, t: time } : null;
      if (Number.isFinite(Number(message.d.hp))) pvpLedger(room, player, message.d, time);   // vida: a guardada no servidor
      player.prevW = player.state?.w;
      player.state = message.d; player.stateAt = now();
      try { utilityRestore43(player, message.d); } catch {}
      if (message.d.spec === 1) {
        // ADM no modo espectador: os outros deixam de receber o estado dele (some para todos, como se saísse)
        if (!player.spec) { player.spec = true; broadcast(room, { t: 'leave', id: player.id }, player); }
        return;
      }
      if (player.spec) {
        player.spec = false;
        broadcast(room, { t: 'join', id: player.id, name: player.name }, player);
        if (player.profile) broadcast(room, { t: 'p', id: player.id, d: player.profile }, player);
      }
      broadcast(room, { t: 's', id: player.id, st: player.stateAt, d: message.d }, player);
      // Carro que este jogador está dirigindo: a sala guarda a última posição dele (e da carreta puxada),
      // então quem entrar depois, ou quem ficar quando o motorista cair, vê o carro onde ele realmente está.
      const car = message.d.car;
      if (isObject(car) && car.seat === 'driver' && typeof car.id === 'string' && Number.isFinite(car.x) && Number.isFinite(car.z)) {
        const world = worlds.get(player.room), stored = world && world.cars.get(car.id);
        if (stored) {
          stored.x = car.x; stored.z = car.z; if (Number.isFinite(car.h)) stored.heading = car.h; if (Number.isFinite(car.fu)) stored.fuel = car.fu;
          stored.engineOn = !!car.en; stored.headlights = !!car.hl; stored.reverse = !!car.rv; stored.speed = 0;
          if (Number.isFinite(car.ic)) stored.impactCount = car.ic; if (Array.isArray(car.bw)) stored.brokenWindows = car.bw.slice(0, 8);
          const tow = car.tw, trailer = Array.isArray(tow) && typeof tow[0] === 'string' ? world.cars.get('tr:' + tow[0]) : null;
          if (trailer && isObject(trailer.tr) && [tow[1], tow[2], tow[3]].every(Number.isFinite)) { trailer.tr.x = tow[1]; trailer.tr.z = tow[2]; trailer.tr.heading = tow[3]; trailer.tr.attachedTo = car.id; }
        }
      }
    } else if (message.t === 'p') {
      if (!isObject(message.d) || data.length > MAX_PROFILE_BYTES) return;
      if (time - player.lastProfile < PROFILE_COOLDOWN_MS) return;
      player.lastProfile = time;
      if (typeof message.d.name === 'string') { player.name = cleanName(message.d.name); message.d.name = player.name; }
      player.profile = message.d;
      if (!player.spec) broadcast(room, { t: 'p', id: player.id, d: message.d }, player);
    } else if (message.t === 'z') {
      // Posições dos zumbis que este jogador está simulando: só retransmite, nada é guardado.
      if (!Array.isArray(message.list) || data.length > 12288) return;
      const relay = { t: 'z', id: player.id, list: message.list.slice(0, 48) };
      if (Array.isArray(message.hp) && message.hp.length) relay.hp = message.hp.slice(0, 32);     // vida que mudou
      // quedas e pulos de janela, sangue, tiros em carros. Avisos de dano e de morte entre jogadores ('k' e 'd')
      // não passam mais por aqui: quem decide acerto, dano e morte é o servidor (mensagens 'pv', 'hit' e 'death').
      if (Array.isArray(message.fx) && message.fx.length) {
        const fx = message.fx.filter(e => !(Array.isArray(e) && e[0] === -1 && (e[1] === 'k' || e[1] === 'd'))).slice(0, 24);
        if (fx.length) relay.fx = fx;
      }
      broadcast(room, relay, player);
    } else if (message.t === 'pv') {
      pvpClaim(room, player, message, time);
    } else if (message.t === 'w') {
      if (data.length > MAX_WORLD_BYTES) return;
      // Confirmação: o jogo reenvia a mudança do mundo que não for confirmada (mensagem descartada pelo limite).
      if (Number.isInteger(message.q) && message.q > 0) send(player.socket, { t: 'w', k: 'ack', q: message.q });
      try { handleWorld(player, room, message); } catch {}
    } else if (message.t === 'week') {
      if (player.room !== OFFICIAL_ROOM) return;
      const world = worldOf(player.room); if (Number.isInteger(message.done) && message.done === world.week) world.refilled = true;
      if (WEEK_TEST && message.bump === 1) { weekShift++; turnWeek(player.room); }   // teste: vira a semana agora
    } else if (message.t === 'rtc') {
      // Voz por proximidade: a voz vai direto de um aparelho para o outro; aqui só passa a combinação da conexão,
      // e só entre jogadores da mesma sala que estão perto um do outro.
      const other = typeof message.to === 'string' ? room.get(message.to) : null;
      if (!other || other === player || !isObject(message.d) || data.length > MAX_RTC_BYTES) return;
      const a = player.state, b = other.state;
      if (message.d.k !== 'bye' && a && b && [a.x, a.z, b.x, b.z].every(Number.isFinite) && Math.hypot(a.x - b.x, a.z - b.z) > RTC_RANGE) return;
      send(other.socket, { t: 'rtc', from: player.id, d: message.d });
    } else if (message.t === 'adm') {
      const fail = admFails.get(ip);
      if (fail && fail.until > time) { send(socket, { t: 'adm', ok: false, msg: 'Muitas tentativas erradas. Espere alguns minutos.' }); return; }
      if (typeof message.code === 'string' && message.code === ADMIN_CODE) {
        player.admin = true; admFails.delete(ip);
        send(socket, { t: 'adm', ok: true, bans: liveBans(time) });
      } else {
        const f = fail && time - (fail.at || 0) < 600000 ? fail : { n: 0, until: 0 };
        f.n++; f.at = time; if (f.n >= 5) f.until = time + 600000; admFails.set(ip, f);
        player.admin = false; send(socket, { t: 'adm', ok: false, msg: 'Código de ADM incorreto.' });
      }
    } else if (message.t === 'bans') {
      // o ADM guarda a lista no aparelho e a reenvia ao entrar: se o servidor reiniciar, os banimentos voltam
      if (!player.admin || !Array.isArray(message.list)) return;
      let any = false; for (const b of message.list.slice(0, 300)) any = mergeBan(b, time) || any;
      if (any) saveBans();
    } else if (message.t === 'ban' || message.t === 'unban') {
      const name = cleanName(message.name);
      if (!player.admin) { send(socket, { t: 'adm', k: message.t, ok: false, msg: 'Só o ADM pode banir.' }); return; }
      if (!String(message.name ?? '').trim()) { send(socket, { t: 'adm', k: message.t, ok: false, msg: 'Use /' + message.t + ' apelido.' }); return; }
      const key = banKey(name);
      if (message.t === 'unban') {
        const had = bans.delete(key); saveBans();
        send(socket, { t: 'adm', k: 'unban', ok: had, name, msg: had ? name + ' não está mais banido.' : name + ' não estava banido.' });
        return;
      }
      const targets = [];
      for (const r of rooms.values()) for (const other of r.values()) if (banKey(other.name) === key) targets.push(other);
      if (targets.some(other => other === player || other.admin)) { send(socket, { t: 'adm', k: 'ban', ok: false, name, msg: 'Não dá para banir um ADM.' }); return; }
      mergeBan({ name, cids: targets.map(other => other.cid).filter(Boolean), until: time + BAN_MS }, time); saveBans();
      const b = bans.get(key);
      for (const other of targets) {
        const where = other.room && rooms.get(other.room);
        leave(other);
        try { send(other.socket, { t: 'err', code: 'banned', until: b.until, msg: banMessage(b) }); } catch {}
        setTimeout(() => { try { other.socket.terminate(); } catch {} }, 300);
        if (where && where.size) broadcast(where, { t: 'c', id: '', name: 'Servidor', m: name + ' foi banido do servidor por 15 dias.' }, null);
      }
      send(socket, { t: 'adm', k: 'ban', ok: true, name, until: b.until, online: targets.length, bans: liveBans(time), msg: name + ' foi banido por 15 dias' + (targets.length ? '.' : ' (não estava no servidor; não entra com esse apelido).') });
    } else if (message.t === 'c') {
      const text = String(message.m ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_CHAT_CHARS);
      if (text && time - player.lastChat >= CHAT_COOLDOWN_MS) { player.lastChat = time; broadcast(room, { t: 'c', id: player.id, name: player.name, m: text }, null); }
    }
    } catch {}
  });

  socket.on('close', () => { connections--; leave(player); });
  socket.on('error', () => {});
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  socket.player = player;
});

// Conexões mortas ou paradas são encerradas para liberar a sala.
setInterval(() => {
  const time = Date.now();
  for (const socket of wss.clients) {
    if (!socket.isAlive || time - socket.player.last > IDLE_MS) { socket.terminate(); continue; }
    socket.isAlive = false;
    try { socket.ping(); } catch {}
  }
  for (const [code, world] of worlds) if (!rooms.has(code) && time - world.touched > WORLD_KEEP_MS) worlds.delete(code);
  for (const [code, world] of worlds) expireCorpses(code, world, time);
  for (const code of rooms.keys()) { const world = worlds.get(code); if (world) world.touched = time; turnWeek(code); }
}, 20000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`Left to Die MP ouvindo na porta ${PORT}`));
