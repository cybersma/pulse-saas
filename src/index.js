const BASE_DOMAIN = 'cybersma.site';
const SESSION_COOKIE = 'pulse_session';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function cookie(request, name) {
  return request.headers.get('Cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith(name + '='))?.slice(name.length + 1);
}

async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

function slugFromRequest(request) {
  const hostname = new URL(request.url).hostname.toLowerCase();
  const suffix = '.' + BASE_DOMAIN;
  if (!hostname.endsWith(suffix)) return null;
  const label = hostname.slice(0, -suffix.length);
  return /^pulse-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label) ? label.slice(6) : null;
}

async function currentUser(request, db) {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) return null;
  return db.prepare('SELECT u.id, u.name, u.email FROM pulse_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .bind(await hashToken(token), Math.floor(Date.now() / 1000)).first();
}

async function exchangeAccess(request, db) {
  const rawToken = new URL(request.url).searchParams.get('access');
  const slug = slugFromRequest(request);
  if (!rawToken || !slug) return null;
  const now = Math.floor(Date.now() / 1000);
  const access = await db.prepare('SELECT pat.*, w.slug FROM pulse_access_tokens pat JOIN saas_deployments d ON d.id = pat.deployment_id JOIN workspaces w ON w.owner_user_id = d.owner_user_id WHERE pat.token_hash = ? AND pat.expires_at > ? AND pat.used_at IS NULL AND w.slug = ? LIMIT 1')
    .bind(await hashToken(rawToken), now, slug).first();
  if (!access) return new Response('Pulse access link không hợp lệ hoặc đã hết hạn', { status: 401 });
  await db.prepare('UPDATE pulse_access_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(now, access.token_hash).run();
  const sessionToken = [...crypto.getRandomValues(new Uint8Array(32))].map(value => value.toString(16).padStart(2, '0')).join('');
  await db.prepare('INSERT INTO pulse_sessions(token_hash, deployment_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await hashToken(sessionToken), access.deployment_id, access.user_id, now + 8 * 60 * 60, now).run();
  return new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': SESSION_COOKIE + '=' + sessionToken + '; Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Lax' } });
}

async function findDeployment(request, db, userId) {
  const slug = slugFromRequest(request);
  if (!slug) return null;
  return db.prepare('SELECT d.*, w.name AS workspace_name, w.slug AS workspace_slug, m.id AS monitor_id, m.name AS monitor_name, m.url AS monitor_url, m.interval_minutes, m.latency_threshold_ms FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ? AND wm.status = \'active\' JOIN saas_deployments d ON d.owner_user_id = w.owner_user_id AND d.product_code = \'website-monitoring\' AND d.status NOT IN (\'stopped\', \'failed\') LEFT JOIN monitors m ON m.id = d.monitor_id WHERE w.slug = ? ORDER BY d.created_at DESC LIMIT 1')
    .bind(userId, slug).first();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

function page(model) {
  const form = model.monitor_id
    ? '<form id="config"><label>Tên monitor<input name="name" value="' + escapeHtml(model.monitor_name) + '" required></label><label>URL website/API<input name="url" type="url" value="' + escapeHtml(model.monitor_url) + '" required></label><label>Chu kỳ<select name="intervalMinutes"><option value="5">Mỗi 5 phút</option><option value="15">Mỗi 15 phút</option><option value="60">Mỗi 60 phút</option></select></label><label>Latency cảnh báo (ms)<input name="latencyThresholdMs" type="number" min="300" max="60000" value="' + (model.latency_threshold_ms || 1000) + '" required></label><button type="submit">Lưu cấu hình</button><p id="message" role="status"></p></form>'
    : '<p>Deployment đã tồn tại nhưng chưa được cấu hình endpoint.</p>';
  return '<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pulse</title><style>:root{font-family:Inter,system-ui,sans-serif;color:#202124;background:#f8fafd}body{margin:0}.top{height:56px;background:#202124;color:#fff;display:flex;align-items:center;padding:0 24px;gap:12px}.brand{font-weight:700}.shell{max-width:880px;margin:48px auto;padding:0 20px}.eyebrow{color:#f6821f;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}h1{font-size:34px;margin:10px 0}p{color:#5f6368;line-height:1.6}.card{background:#fff;border:1px solid #dadce0;border-radius:8px;padding:28px;box-shadow:0 1px 2px #0000000d}label{display:grid;gap:8px;font-weight:600;margin:18px 0}input,select{box-sizing:border-box;width:100%;padding:12px;border:1px solid #dadce0;border-radius:6px;font:inherit}button{border:0;border-radius:6px;background:#1a73e8;color:#fff;padding:11px 18px;font-weight:700;cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #8ab4f8;outline-offset:2px}#message{min-height:20px;color:#137333}</style></head><body><header class="top"><span class="brand">CYBERSMA</span><span>Pulse</span></header><main class="shell"><p class="eyebrow">Website Monitoring</p><h1>' + escapeHtml(model.workspace_name) + ' · Pulse</h1><p>Deployment ' + escapeHtml(model.id) + ' · Trạng thái ' + escapeHtml(model.status) + '.</p><section class="card">' + form + '<p><a href="https://cybersma.site/portal.html">Mở Portal</a></p></section></main><script>const form=document.querySelector("#config");form?.addEventListener("submit",async event=>{event.preventDefault();const message=document.querySelector("#message"),button=form.querySelector("button");button.disabled=true;message.textContent="Đang lưu…";try{const response=await fetch("/api/pulse/configure",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(Object.fromEntries(new FormData(form)))}),body=await response.json();if(!response.ok)throw new Error(body.message||"Không thể lưu cấu hình");message.textContent="Đã lưu cấu hình Pulse."}catch(error){message.textContent=error.message}finally{button.disabled=false}});</script></body></html>';
}

async function handle(request, env) {
  const accessResponse = await exchangeAccess(request, env.DB);
  if (accessResponse) return accessResponse;
  const user = await currentUser(request, env.DB);
  if (!user) return Response.redirect('https://cybersma.site/?auth=login', 302);
  const deployment = await findDeployment(request, env.DB, user.id);
  if (!deployment) return new Response('Pulse deployment không tồn tại', { status: 404 });
  const url = new URL(request.url);
  if (url.pathname === '/api/pulse') return json({ deployment: { id: deployment.id, status: deployment.status, workspace: deployment.workspace_slug }, monitor: deployment.monitor_id ? { id: deployment.monitor_id, name: deployment.monitor_name, url: deployment.monitor_url, intervalMinutes: deployment.interval_minutes, latencyThresholdMs: deployment.latency_threshold_ms } : null });
  if (request.method === 'POST' && url.pathname === '/api/pulse/configure') {
    const body = await request.json();
    const name = String(body.name || '').trim();
    const target = String(body.url || '').trim();
    const interval = Number(body.intervalMinutes);
    const latency = Number(body.latencyThresholdMs);
    if (!name || name.length > 120 || !/^https?:\/\//i.test(target) || target.length > 500 || ![5, 15, 60].includes(interval) || !Number.isInteger(latency) || latency < 300 || latency > 60000) return json({ message: 'Cấu hình Pulse không hợp lệ' }, 400);
    const now = Math.floor(Date.now() / 1000);
    const monitorId = deployment.monitor_id || crypto.randomUUID();
    if (deployment.monitor_id) {
      await env.DB.prepare('UPDATE monitors SET name = ?, url = ?, interval_minutes = ?, latency_threshold_ms = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?').bind(name, target, interval, latency, now, monitorId, user.id).run();
    } else {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO monitors(id, owner_user_id, name, url, interval_minutes, latency_threshold_ms, enabled, status, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, \'unknown\', 0, ?, ?)').bind(monitorId, user.id, name, target, interval, latency, now, now),
        env.DB.prepare('UPDATE saas_deployments SET monitor_id = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?').bind(monitorId, now, deployment.id, user.id),
      ]);
    }
    return json({ ok: true, monitorId });
  }
  return new Response(page(deployment), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    if (!slugFromRequest(request)) return new Response('Not found', { status: 404 });
    try { return await handle(request, env); } catch (error) { return json({ message: error.message || 'Pulse runtime error' }, 500); }
  },
};
