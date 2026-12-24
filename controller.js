// KangMuse Armor controller v1 — combined arms: missile + MBT + drone spotter + scout.
// Own code. Key ideas vs the starter: contact memory, focus-fire on the weakest
// reachable enemy, lead moving targets, per-kind range bands, split objective
// assignment, artillery dodge, halt-to-fire for the MBT, terrain passability
// read from the rules (buildings class 8 included).
const FP = 65536;
const FULL = 4096;
let rules, map, side, centre, memory = {}, lastSay = -999;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// steer toward a point, fanning headings around impassable terrain
function drive(order, u, spec, gx, gy, speed) {
  let want = angleTo(u.x, u.y, gx, gy);
  if (u.kind !== "drone") {
    const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024, 1280, -1280];
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (passable(u.x + Math.cos(rad) * FP * 2, u.y + Math.sin(rad) * FP * 2) &&
          passable(u.x + Math.cos(rad) * FP * 3.5, u.y + Math.sin(rad) * FP * 3.5)) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : Math.round(FP * speed);
  if (u.blocked) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
}
function leadPoint(u, c, spec) {
  // estimate contact velocity from heading/speed, lead by shell flight time
  const shell = (spec.gun && spec.gun.shellSpeed) || FP * 2;
  const t = dist(u.x, u.y, c.x, c.y) / Math.max(1, shell);
  const rad = (c.heading / FULL) * 2 * Math.PI;
  return [Math.round(c.x + Math.cos(rad) * c.speed * t),
          Math.round(c.y + Math.sin(rad) * c.speed * t)];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["apc", "mbt", "engineer", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; memory = {};
    centre = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
  },
  tick(o) {
    const units = [];
    // contact memory: remember last seen position for 10 s
    for (const c of o.contacts) memory[c.id] = { ...c, seen: o.tick };
    for (const id in memory) if (o.tick - memory[id].seen > 200) delete memory[id];
    const known = Object.values(memory);
    const objs = (o.objectives || []).slice().sort((a, b) => b.weight - a.weight);
    const heavy = objs[0] || null;

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const range = spec.gun ? spec.gun.maxRange : 0;

      // focus fire: weakest enemy in/near range, else nearest remembered
      let target = null, bestScore = -1e18, targetDist = Infinity;
      for (const c of known) {
        const d = dist(u.x, u.y, c.x, c.y);
        const fresh = o.tick - c.seen <= 2;
        let s = (1 - c.hpFrac / FP) * 3 - d / (FP * 20);
        if (c.kind === "drone" && u.kind === "mbt") s -= 2; // flat cannon can't hit drones (s3)
        if (fresh) s += 1;
        if (s > bestScore) { bestScore = s; target = c; targetDist = d; }
      }
      const seenNow = target && o.tick - target.seen <= 2;

      // artillery dodge: shell landing near us -> sprint sideways
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4 && u.kind !== "drone") {
          const a = angleTo(inc.x, inc.y, u.x, u.y) + 1024;
          const rad = (a / FULL) * 2 * Math.PI;
          if (o.canMove) drive(order, u, spec, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, 1);
          dodging = true; break;
        }
      }

      // objective-first: get inside the assigned point before settling to fight
      let assigned = heavy;
      if (u.kind === "scout") {
        let gs = -1;
        for (const ob of objs) {
          if (ob.owner === side && ob.state === "held") continue;
          const s = ob.weight / (1 + dist(u.x, u.y, ob.x, ob.y) / FP);
          if (s > gs) { gs = s; assigned = ob; }
        }
      }
      const onPoint = assigned && dist(u.x, u.y, assigned.x, assigned.y) <= (assigned.radius || FP*3) * 0.7;
      if (!dodging && o.canMove && assigned && !onPoint && u.kind !== "drone") {
        // only pause to shoot if a target is point-blank and we are the MBT
        if (!(u.kind === "mbt" && seenNow && targetDist < FP * 10))
          drive(order, u, spec, assigned.x, assigned.y, 1);
        else order.throttle = 0;
      } else if (!dodging && o.canMove) {
        if (u.kind === "drone") {
          // spotter: hover ahead of the squad toward the heavy objective / last contact
          const anchor = target ? [target.x, target.y] : (heavy ? [heavy.x, heavy.y] : centre);
          const d = dist(u.x, u.y, anchor[0], anchor[1]);
          if (d > FP * 14) drive(order, u, spec, anchor[0], anchor[1], 1);
          else if (d < FP * 8) drive(order, u, spec, u.x * 2 - anchor[0], u.y * 2 - anchor[1], 0.7);
          else order.throttle = 0;
        } else if (u.kind === "missile") {
          // keep 18-32 tiles from target, else trail behind the MBT toward objective
          if (target && targetDist < FP * 16) drive(order, u, spec, u.x * 2 - target.x, u.y * 2 - target.y, 0.9);
          else if (target && targetDist > FP * 34) drive(order, u, spec, target.x, target.y, 0.9);
          else if (!target && heavy) drive(order, u, spec, heavy.x, heavy.y, 0.6);
          else order.throttle = 0;
        } else if (u.kind === "scout") {
          // grab the best flank we don't hold; kite at 10-14 tiles when fighting
          if (seenNow && targetDist < FP * 9) drive(order, u, spec, u.x * 2 - target.x, u.y * 2 - target.y, 1);
          else if (seenNow && targetDist <= range) order.throttle = 0;
          else {
            let goal = null, gs = -1;
            for (const ob of objs) {
              if (ob.owner === side && ob.state === "held") continue;
              const s = ob.weight / (1 + dist(u.x, u.y, ob.x, ob.y) / FP);
              if (s > gs) { gs = s; goal = ob; }
            }
            const g = goal ? [goal.x, goal.y] : (target ? [target.x, target.y] : centre);
            if (dist(u.x, u.y, g[0], g[1]) > FP * 2) drive(order, u, spec, g[0], g[1], 1);
            else order.throttle = 0;
          }
        } else { // mbt: take/hold heavy objective, fight at 14-24 tiles, halt to fire
          if (seenNow && targetDist < FP * 11) drive(order, u, spec, u.x * 2 - target.x, u.y * 2 - target.y, 0.8);
          else if (seenNow && targetDist <= range * 0.9) order.throttle = 0;
          else if (heavy && dist(u.x, u.y, heavy.x, heavy.y) > FP * 2.5) drive(order, u, spec, heavy.x, heavy.y, 1);
          else if (!heavy && target) drive(order, u, spec, target.x, target.y, 0.9);
          else order.throttle = 0;
        }
      }

      if (u.kind === "engineer" && onPoint && seenNow && u.charges && u.charges.smoke > 0 && o.tick % 300 === 0)
        order.ability = "smoke";
      // weapons
      if (target && spec.gun && spec.gun.mode !== "none") {
        if (spec.gun.mode === "direct") {
          const aim = leadPoint(u, target, spec);
          order.aimAt = aim;
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= spec.gun.aimTolerance;
          // friendly-fire guard: ally close to the firing line -> hold
          let laneClear = true;
          for (const a of o.units) {
            if (!a.alive || a.id === u.id || a.kind === "drone") continue;
            const t = ((a.x - u.x) * (target.x - u.x) + (a.y - u.y) * (target.y - u.y)) /
                      Math.max(1, targetDist * targetDist);
            if (t > 0.05 && t < 0.95) {
              const px = u.x + (target.x - u.x) * t, py = u.y + (target.y - u.y) * t;
              if (dist(a.x, a.y, px, py) < FP * 1.6) { laneClear = false; break; }
            }
          }
          if (seenNow && u.reload === 0 && aimed && targetDist <= range && laneClear) order.fire = true;
        } else if (spec.gun.mode === "lock" || u.kind === "missile") {
          order.target = target.id;
          order.aimAt = [target.x, target.y];
          if (u.reload === 0 && targetDist >= spec.gun.minRange && targetDist <= range &&
              (u.lockTicks || 0) >= (spec.gun.lockTicks || 40)) order.fire = true;
        } else if (u.reload === 0 && targetDist >= (spec.gun.minRange || 0) && targetDist <= range) {
          order.fire = leadPoint(u, target, spec);
        }
      }
      units.push(order);
    }
    const out = { units };
    if (o.tick - lastSay > 400) { out.say = "KangMuse v2: APC+MBT+engineer+scout, sit on points, focus weakest"; lastSay = o.tick; }
    return out;
  },
};
