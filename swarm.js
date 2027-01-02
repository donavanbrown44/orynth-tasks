// Five drones cross the opening screen in a V, bottom left to top right.

// [behind the leader, to the side, scale, phase]. The leader is last, so it draws on top.
const FORMATION = [[.30, -1, .9, 1.1], [.30, 1, .92, 2.7], [.15, -.5, .96, .4], [.15, .5, .95, 4.2], [0, 0, 1, 3.3]];

export function swarm(canvas, img, seconds) {
  const W = canvas.clientWidth, H = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 3);
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.imageSmoothingQuality = "high";

  const P = [[-.34 * W, 1.12 * H], [.30 * W, .62 * H], [1.34 * W, -.16 * H]]; // a gentle curve
  const at = (s, k) => (1 - s) * (1 - s) * P[0][k] + 2 * s * (1 - s) * P[1][k] + s * s * P[2][k];
  const slope = (s, k) => 2 * (1 - s) * (P[1][k] - P[0][k]) + 2 * s * (P[2][k] - P[1][k]);
  const size = Math.min(W * .44, 230);
  const place = (x, y, turn, draw) => { ctx.save(); ctx.translate(x, y); ctx.rotate(turn); draw(); ctx.restore(); };

  function frame(sec) {
    ctx.clearRect(0, 0, W, H);
    const drones = FORMATION.map(([lag, side, scale, ph]) => {
      const u = .06 + (sec / seconds) * 1.3 - lag;
      const s = u + .055 * Math.sin(2 * Math.PI * u); // a little slower mid screen
      const h = Math.atan2(slope(s, 1), slope(s, 0));
      const off = side * size * 1.24 + 3 * Math.sin(sec * 3.1 + ph);
      return {
        x: at(s, 0) - Math.sin(h) * off, y: at(s, 1) + Math.cos(h) * off,
        turn: h + Math.PI / 4 + .035 * Math.sin(sec * 2.3 + ph),
        z: size * scale * (1 + .012 * Math.sin(sec * 4 + ph)), ph,
      };
    });
    for (const d of drones) place(d.x + d.z * .16, d.y + d.z * .42, d.turn, () => { const z = d.z * 1.38; ctx.drawImage(img.shadow, -z / 2, -z / 2, z, z); });
    for (const d of drones) place(d.x, d.y, d.turn, () => {
      ctx.drawImage(img.drone, -d.z / 2, -d.z / 2, d.z, d.z);
      const r = d.z * .4035, q = d.z * .215;
      [[0, -r, 1], [0, r, 1], [-r, 0, -1], [r, 0, -1]].forEach(([x, y, way], i) => {
        place(x, y, way * (sec * 26 + i * 1.3 + d.ph), () => { ctx.scale(way, 1); ctx.drawImage(img.prop, -q, -q, 2 * q, 2 * q); });
      });
    });
  }

  let id = 0, start = null;
  const tick = (now) => { start ??= now; frame((now - start) / 1000); id = requestAnimationFrame(tick); };
  id = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(id);
}
