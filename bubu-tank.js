// bubu-tank v3 — original Armor controller for battle.training (Season 3, s3.0.1; also s2-safe)
// Draft: missile + MBT + drone + scout (12 pts). Doctrine:
//  - drone spots from altitude, missile locks through the data link; MBT anchors the fight;
//    scout takes ground and spots. Focus fire on one target at a time (highest-value kind,
//    then lowest HP), lead moving targets, stop to shoot (zero dispersion when halted),
//    dodge incoming artillery, never fire through a friendly hull (s3 friendly fire),
//    never drive into impassable terrain (read from rules.terrainSpeed).
// Written from the controller API docs, not copied from the starter or any entrant.

const FP = 65536;
const FULL = 4096;

let rules, map, side, R;
let mem = {};          // contact memory: id -> {kind,x,y,heading,speed,hpFrac,tick}
let centreObj = null;  // objective nearest map centre (opens late in s3)
let tickNow = 0;
let missileTgt = 0;    // persistent missile target id (switching resets the lock)
let missileTgtSeen = -9999;
let stuck = {};        // unit id -> {until, dir} reverse-and-turn recovery
let spawn = null;      // own spawn point (resupply point for finite ammo)

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

// steer toward a point, fanning out around obstacles (ground units only)
function moveTo(u, spec, gx, gy, frac) {
  const order = {};
  // stuck recovery: keep reversing + turning one way for a while
  const st = stuck[u.id];
  if (st && tickNow < st.until) {
    order.throttle = -Math.round(FP * 0.6);
    order.steer = st.dir * FP;
    return order;
  }
  if (st) delete stuck[u.id];
  let want = angleTo(u.x, u.y, gx, gy);
  if (u.kind !== "drone") {
    const offsets = [0, 341, -341, 683, -683, 1024, -1024, 1536, -1536];
    let ok = false;
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) { want = a; ok = true; break; }
    }
    if (!ok) want = (want + 2048) & (FULL - 1); // turn around
  }
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : Math.round(FP * frac);
  if (u.blocked) {
    // start a 25-tick reverse-and-turn instead of flipping every tick
    stuck[u.id] = { until: tickNow + 25, dir: (u.id % 2 === 0) ? 1 : -1 };
    order.throttle = -Math.round(FP * 0.6);
    order.steer = stuck[u.id].dir * FP;
  }
  return order;
}

// is a friendly ground hull between shooter and target (s3 friendly fire)?
function laneClear(u, tx, ty, friendlies) {
  for (const f of friendlies) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    const dx = tx - u.x, dy = ty - u.y;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    let t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.3) return false;
  }
  return true;
}

const KIND_VALUE = { missile: 100, artillery: 95, mbt: 80, apc: 60, scout: 45, engineer: 40, drone: 35 };

// is this contact sitting on an objective (worth killing to unseat it)?
function onObjective(c, objectives) {
  for (const o of objectives || []) {
    if (dist(c.x, c.y, o.x, o.y) < (o.radius || FP * 4)) return true;
  }
  return false;
}

function pickObjective(u, objectives) {
  let best = null, score = -1;
  for (const o of objectives || []) {
    if (o === centreObj && rules.centreOpensAt && tickNow < rules.centreOpensAt) continue;
    if (o.owner === side && o.state === "held") continue;
    const s = o.weight / (1 + dist(u.x, u.y, o.x, o.y) / FP);
    if (s > score) { score = s; best = o; }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["missile", "mbt", "drone", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; R = h.rules; map = h.map; side = h.side;
    mem = {};
    const sp = (h.map.spawns || [])[h.side];
    spawn = sp ? [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2] : [map.width / 2 * FP, map.height / 2 * FP];
    // centre objective = the one nearest the map centre
    let bc = null, bd = Infinity;
    const cx = map.width / 2 * FP, cy = map.height / 2 * FP;
    for (const o of h.objectives || []) {
      const d = dist(cx, cy, o.x, o.y);
      if (d < bd) { bd = d; bc = o; }
    }
    centreObj = bc;
  },

  tick(o) {
    tickNow = o.tick;
    const live = o.contacts || [];
    // update memory
    for (const c of live) mem[c.id] = { kind: c.kind, x: c.x, y: c.y, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac, tick: o.tick };
    for (const id in mem) if (o.tick - mem[id].tick > 400) delete mem[id];

    const friendlies = o.units.filter(u => u.alive);
    const orders = [];
    // squad focus: highest-value live contact; +40 if it sits on an objective (unseating it wins ground)
    let focus = null, fv = -Infinity;
    for (const c of live) {
      let v = (KIND_VALUE[c.kind] ?? 30) + (1 - (c.hpFrac ?? 65536) / FP) * 30;
      if (onObjective(c, o.objectives)) v += 40;
      if (v > fv) { fv = v; focus = c; }
    }
    // persistent missile target: switching resets the lock, so keep one until it dies or vanishes 60+ ticks
    let mt = live.find(c => c.id === missileTgt);
    if (mt) missileTgtSeen = o.tick;
    if (!mt && (missileTgt === 0 || o.tick - missileTgtSeen > 60)) {
      let bv = -Infinity;
      for (const c of live) {
        if (c.kind === "drone") continue; // missiles are for ground hulls
        const v = (KIND_VALUE[c.kind] ?? 30) + (1 - (c.hpFrac ?? 65536) / FP) * 30;
        if (v > bv) { bv = v; mt = c; }
      }
      missileTgt = mt ? mt.id : 0;
      if (mt) missileTgtSeen = o.tick;
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // nearest live enemy to this unit
      let near = null, nearD = Infinity;
      for (const c of live) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }

      // --- artillery dodge: incoming shell landing close ---
      let dodge = null;
      for (const s of o.incoming || []) {
        if (s.ticks <= 30 && dist(u.x, u.y, s.x, s.y) < FP * 4) {
          dodge = [u.x + (u.x - s.x) * 2, u.y + (u.y - s.y) * 2];
          break;
        }
      }

      // --- target for this unit: missile keeps its persistent lock target; others take the squad focus ---
      const tgt = u.kind === "missile" ? (mt || null) : (focus || near);
      // predicted aim point (lead the target by shell flight time)
      let aimX = 0, aimY = 0, tgtD = Infinity;
      if (tgt) {
        tgtD = dist(u.x, u.y, tgt.x, tgt.y);
        const spd = spec.gun && spec.gun.shellSpeed ? spec.gun.shellSpeed : 0;
        const flight = spd > 0 ? tgtD / spd : 0;
        const vx = Math.cos((tgt.heading / FULL) * 2 * Math.PI) * (tgt.speed || 0);
        const vy = Math.sin((tgt.heading / FULL) * 2 * Math.PI) * (tgt.speed || 0);
        aimX = tgt.x + Math.round(vx * flight);
        aimY = tgt.y + Math.round(vy * flight);
      }

      // --- movement goal by role ---
      let goal = null, frac = 0.85;
      // out of ammo (missile 6 / MBT 18 under s3): go home and resupply, park once there
      const resupply = (u.ammo === 0);
      if (resupply && spawn) {
        goal = dist(u.x, u.y, spawn[0], spawn[1]) > FP * 2 ? spawn : null;
        frac = 1;
      }
      if (dodge) { goal = dodge; frac = 1; }
      else if (!resupply && u.kind === "scout") {
        const obj = pickObjective(u, o.objectives);
        if (near && nearD < FP * 10) goal = [u.x * 2 - near.x, u.y * 2 - near.y]; // flee close enemies
        else if (obj) goal = [obj.x, obj.y];
        frac = 1;
      } else if (u.kind === "drone") {
        // hover 15-25 tiles from nearest enemy, over the fight; else over best objective
        if (near) {
          const want = FP * 20;
          const dx = u.x - near.x, dy = u.y - near.y, d = Math.max(1, Math.hypot(dx, dy));
          goal = nearD < want ? [u.x + Math.round(dx / d * FP * 6), u.y + Math.round(dy / d * FP * 6)]
                              : [near.x + Math.round(dx / d * want), near.y + Math.round(dy / d * want)];
        } else {
          const obj = pickObjective(u, o.objectives);
          goal = obj ? [obj.x, obj.y] : [map.width / 2 * FP, map.height / 2 * FP];
        }
        frac = 0.7;
      } else if (u.kind === "missile") {
        if (tgt) {
          // hold 22-35 tiles from target
          const want = FP * 28;
          const dx = u.x - tgt.x, dy = u.y - tgt.y, d = Math.max(1, Math.hypot(dx, dy));
          goal = tgtD < FP * 20 ? [u.x + Math.round(dx / d * FP * 8), u.y + Math.round(dy / d * FP * 8)]
               : tgtD > FP * 38 ? [tgt.x, tgt.y]
               : null; // in the band: hold still (steady lock)
        } else {
          const obj = pickObjective(u, o.objectives);
          goal = obj ? [obj.x, obj.y] : null;
        }
        frac = 0.8;
      } else { // mbt
        if (tgt) {
          const want = FP * 20;
          const dx = u.x - tgt.x, dy = u.y - tgt.y, d = Math.max(1, Math.hypot(dx, dy));
          goal = tgtD > FP * 24 ? [tgt.x + Math.round(dx / d * want), tgt.y + Math.round(dy / d * want)]
               : tgtD < FP * 10 ? [u.x + Math.round(dx / d * FP * 6), u.y + Math.round(dy / d * FP * 6)]
               : null; // in range: halt and shoot
        } else {
          const obj = pickObjective(u, o.objectives);
          goal = obj ? [obj.x, obj.y] : null;
        }
        frac = 0.85;
      }

      if (goal && o.canMove) {
        const mv = moveTo(u, spec, goal[0], goal[1], frac);
        order.steer = mv.steer; order.throttle = mv.throttle;
      }

      // --- weapons ---
      if (tgt && o.canMove !== false && !resupply) {
        if (u.kind === "missile") {
          // keep the lock alive every tick; fire only once the lock has built (lockTicks counts up)
          order.target = tgt.id;
          const lockNeed = (spec.gun.lockTicks || 40);
          if (u.lockTarget === tgt.id && u.lockTicks >= lockNeed && u.reload === 0 && (u.ammo ?? -1) !== 0 && tgtD >= (spec.gun.minRange || 0) && tgtD <= spec.gun.maxRange) {
            order.fire = true;
          }
        } else if (spec.gun && spec.gun.mode === "direct") {
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= (spec.gun.aimTolerance || 102);
          const inRange = tgtD <= spec.gun.maxRange * 0.98;
          if (u.reload === 0 && (u.ammo ?? -1) !== 0 && aimed && inRange && laneClear(u, aimX, aimY, friendlies)) {
            order.aimAt = [aimX, aimY];
            order.fire = [aimX, aimY];
          } else if (tgtD <= spec.gun.maxRange) {
            order.aimAt = [aimX, aimY];
          }
        } else if (spec.gun && spec.gun.mode === "indirect") {
          if (u.reload === 0 && tgtD >= spec.gun.minRange && tgtD <= spec.gun.maxRange) {
            order.fire = [aimX, aimY];
          }
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
