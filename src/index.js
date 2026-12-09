const SESSION_COOKIE = 'pulse_session';

function platformUrl(env) {
  return String(env.PLATFORM_URL || '').replace(/\/$/, '');
}

function baseDomain(env) {
  return String(env.BASE_DOMAIN || new URL(platformUrl(env)).hostname).toLowerCase();
}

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

function slugFromRequest(request, env) {
  const hostname = new URL(request.url).hostname.toLowerCase();
  const suffix = '.' + baseDomain(env);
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

function clearSessionCookie() {
  return SESSION_COOKIE + '=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax';
}

async function exchangeAccess(request, db) {
  const rawToken = new URL(request.url).searchParams.get('access');
  const slug = slugFromRequest(request, env);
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

async function findDeployment(request, db, userId, env) {
  const slug = slugFromRequest(request, env);
  if (!slug) return null;
  return db.prepare('SELECT d.*, w.name AS workspace_name, w.slug AS workspace_slug, m.id AS monitor_id, m.name AS monitor_name, m.url AS monitor_url, m.interval_minutes, m.latency_threshold_ms, m.status AS monitor_status, m.last_status_code, m.last_latency_ms, m.last_error, m.last_checked_at FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ? AND wm.status = \'active\' JOIN saas_deployments d ON d.owner_user_id = w.owner_user_id AND d.product_code = \'website-monitoring\' AND d.status NOT IN (\'stopped\', \'failed\') LEFT JOIN monitors m ON m.id = d.monitor_id WHERE w.slug = ? ORDER BY d.created_at DESC LIMIT 1')
    .bind(userId, slug).first();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

function page(model, dashboard = { checks: [], incidents: [] }) {
  const monitor = model.monitor_id ? {
    name: model.monitor_name,
    url: model.monitor_url,
    interval: model.interval_minutes,
    latency: model.latency_threshold_ms,
    status: model.monitor_status || 'unknown',
    lastStatusCode: model.last_status_code,
    lastLatency: model.last_latency_ms,
    lastError: model.last_error,
    lastChecked: model.last_checked_at,
  } : null;
  const monitors = model.monitors || (monitor ? [{ id: model.monitor_id, name: monitor.name, url: monitor.url }] : []);
  const monitorOptions = monitors.map(item => '<option value="' + escapeHtml(item.id) + '">' + escapeHtml(item.name) + ' · ' + escapeHtml(item.url) + '</option>').join('');
  const statusLabels = { up: 'Hoạt động', degraded: 'Chậm', down: 'Đang lỗi', unknown: 'Chưa kiểm tra' };
  const status = monitor ? (statusLabels[monitor.status] || statusLabels.unknown) : 'Chưa cấu hình';
  const checks = dashboard.checks || [];
  const incidents = dashboard.incidents || [];
  const upChecks = checks.filter(check => check.status === 'up').length;
  const uptime = checks.length ? Math.round((upChecks / checks.length) * 100) : 0;
  const avgLatency = checks.length ? Math.round(checks.reduce((sum, check) => sum + Number(check.latency_ms || 0), 0) / checks.length) : 0;
  const accountName = model.user_name || model.user_email || 'Tài khoản';
  const accountInitial = escapeHtml(accountName.trim().charAt(0).toUpperCase() || 'U');
  const accountMenu = '<details class="account"><summary aria-label="Mở menu tài khoản"><span class="avatar">' + accountInitial + '</span><span class="account-caret">⌄</span></summary><div class="account-popover"><strong>' + escapeHtml(accountName) + '</strong><span>' + escapeHtml(model.user_email || '') + '</span><hr><button type="button" data-logout>Đăng xuất</button></div></details>';
  const form = '<form id="config"><label>Website đang cấu hình<select name="monitorId"><option value="">Website mới</option>' + monitorOptions + '</select></label><div class="form-grid"><label>Tên monitor<input name="name" value="' + escapeHtml(monitor?.name || '') + '" required maxlength="120" placeholder="Website công ty"></label><label>URL website/API<input name="url" type="url" value="' + escapeHtml(monitor?.url || '') + '" required maxlength="500" placeholder="https://example.com"></label><label>Chu kỳ<select name="intervalMinutes"><option value="5"' + (monitor?.interval === 5 ? ' selected' : '') + '>Mỗi 5 phút</option><option value="15"' + (monitor?.interval === 15 ? ' selected' : '') + '>Mỗi 15 phút</option><option value="60"' + (monitor?.interval === 60 ? ' selected' : '') + '>Mỗi 60 phút</option></select></label><label>Latency cảnh báo (ms)<input name="latencyThresholdMs" type="number" min="300" max="60000" value="' + (monitor?.latency || 1000) + '" required></label></div><button type="submit">Lưu cấu hình</button><p id="message" role="status"></p></form>';
  const checkRows = checks.length ? checks.map(check => '<tr><td><span class="status-dot ' + escapeHtml(check.status) + '"></span>' + escapeHtml(statusLabels[check.status] || check.status) + '</td><td>' + escapeHtml(check.status_code || '—') + '</td><td>' + escapeHtml(check.latency_ms ? check.latency_ms + ' ms' : '—') + '</td><td>' + escapeHtml(check.error_message || '—') + '</td><td>' + new Date(Number(check.checked_at) * 1000).toLocaleString('vi-VN') + '</td></tr>').join('') : '<tr><td colspan="5" class="empty">Chưa có lần kiểm tra nào.</td></tr>';
  const incidentRows = incidents.length ? incidents.map(incident => '<tr><td><span class="status-pill ' + escapeHtml(incident.status) + '">' + escapeHtml(incident.status === 'open' ? 'Đang mở' : 'Đã xử lý') + '</span></td><td>' + escapeHtml(incident.severity) + '</td><td>' + escapeHtml(incident.message) + '</td><td>' + new Date(Number(incident.opened_at) * 1000).toLocaleString('vi-VN') + '</td></tr>').join('') : '<tr><td colspan="4" class="empty">Không có incident.</td></tr>';
  const dashboardMarkup = monitor ? '<section class="metrics"><article><small>Trạng thái</small><strong class="status-text ' + escapeHtml(monitor.status) + '">' + escapeHtml(status) + '</strong><span>' + escapeHtml(monitor.lastError || 'Endpoint đang được theo dõi') + '</span></article><article><small>Uptime gần đây</small><strong>' + uptime + '%</strong><span>' + checks.length + ' lần kiểm tra gần nhất</span></article><article><small>Latency trung bình</small><strong>' + (avgLatency ? avgLatency + ' ms' : '—') + '</strong><span>Ngưỡng cảnh báo ' + monitor.latency + ' ms</span></article><article><small>Lần kiểm tra cuối</small><strong>' + (monitor.lastChecked ? new Date(Number(monitor.lastChecked) * 1000).toLocaleTimeString('vi-VN') : '—') + '</strong><span>HTTP ' + escapeHtml(monitor.lastStatusCode || '—') + '</span></article></section><div class="dashboard-grid"><section class="card"><div class="section-head"><div><h2>Lịch sử kiểm tra</h2><p>20 lần kiểm tra gần nhất của endpoint.</p></div><span class="status-pill neutral">' + escapeHtml(monitor.url) + '</span></div><div class="table-wrap"><table><thead><tr><th>Trạng thái</th><th>HTTP</th><th>Latency</th><th>Thông tin</th><th>Thời gian</th></tr></thead><tbody>' + checkRows + '</tbody></table></div></section><section class="card"><div class="section-head"><div><h2>Incidents</h2><p>Sự cố được phát hiện từ lịch kiểm tra.</p></div></div><div class="table-wrap"><table><thead><tr><th>Trạng thái</th><th>Mức độ</th><th>Mô tả</th><th>Bắt đầu</th></tr></thead><tbody>' + incidentRows + '</tbody></table></div></section></div><details class="card config"><summary>Cấu hình monitor</summary>' + form + '</details>' : '<section class="card empty-state"><h2>Bắt đầu theo dõi website</h2><p>Deployment đã sẵn sàng. Nhập endpoint bên dưới để Pulse bắt đầu kiểm tra và tạo dashboard vận hành.</p>' + form + '</section>';
  return '<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="300"><title>' + escapeHtml(model.workspace_name) + ' · Pulse</title><style>:root{font-family:Inter,system-ui,sans-serif;color:#202124;background:#f8fafd}*{box-sizing:border-box}body{margin:0}.top{height:58px;background:#202124;color:#fff;display:flex;align-items:center;padding:0 24px;gap:12px}.brand{font-weight:800}.account{margin-left:auto;position:relative}.account summary{list-style:none;display:flex;align-items:center;gap:8px;cursor:pointer}.account summary::-webkit-details-marker{display:none}.avatar{display:grid;place-items:center;width:32px;height:32px;border-radius:50%;background:#d2e3fc;color:#174ea6;font-weight:800}.account-caret{color:#d2e3fc}.account-popover{position:absolute;right:0;top:42px;z-index:5;display:grid;min-width:210px;gap:6px;padding:14px;background:#fff;color:#202124;border:1px solid #dadce0;border-radius:8px;box-shadow:0 8px 24px #0002}.account-popover span{color:#5f6368;font-size:12px;overflow-wrap:anywhere}.account-popover hr{width:100%;border:0;border-top:1px solid #eef1f5;margin:5px 0}.account-popover button{margin:0;background:transparent;color:#174ea6;text-align:left;padding:5px 0}.shell{max-width:1180px;margin:34px auto;padding:0 22px}.eyebrow{color:#f6821f;font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}.heading{display:flex;align-items:end;justify-content:space-between;gap:20px;margin-bottom:22px}h1{font-size:34px;letter-spacing:-.04em;margin:8px 0}h2{font-size:17px;margin:0}p{color:#5f6368;line-height:1.5;margin:6px 0}.subtle{color:#5f6368}.status-pill{display:inline-flex;align-items:center;gap:6px;padding:5px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#e8f0fe;color:#1967d2}.status-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}.status-pill.open,.status-text.down{background:#fce8e6;color:#b3261e}.status-pill.resolved,.status-text.up{background:#e6f4ea;color:#137333}.status-text{display:inline-block;color:#1967d2}.status-text.degraded{color:#b06000}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:14px}.metrics article,.card{background:#fff;border:1px solid #dadce0;border-radius:8px;padding:20px;box-shadow:0 1px 2px #0000000d}.metrics small{display:block;color:#5f6368;font-size:12px}.metrics strong{display:block;font-size:25px;margin:10px 0 5px}.metrics span{display:block;color:#6b7280;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dashboard-grid{display:grid;grid-template-columns:1.4fr 1fr;gap:14px;margin-top:14px}.section-head{display:flex;justify-content:space-between;gap:16px;align-items:start;margin-bottom:18px}.section-head p{font-size:13px}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:12px}th{text-align:left;color:#6b7280;font-size:11px;text-transform:uppercase;letter-spacing:.05em;padding:0 10px 10px;white-space:nowrap}td{border-top:1px solid #eef1f5;padding:11px 10px;color:#4b5563;white-space:nowrap}.status-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;background:#9aa0a6}.status-dot.up{background:#1e8e3e}.status-dot.degraded{background:#f9ab00}.status-dot.down{background:#d93025}.empty{text-align:center;padding:28px;color:#6b7280}.config{margin-top:14px}.config summary{cursor:pointer;font-weight:700}.config form{margin-top:18px}.form-grid{display:grid;grid-template-columns:1fr 1.5fr 1fr 1fr;gap:14px}label{display:grid;gap:7px;font-weight:650;font-size:13px}input,select{width:100%;padding:11px;border:1px solid #dadce0;border-radius:6px;font:inherit}button{border:0;border-radius:6px;background:#1a73e8;color:#fff;padding:11px 18px;font-weight:700;cursor:pointer;margin-top:16px}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #8ab4f8;outline-offset:2px}#message{min-height:20px;color:#137333}.empty-state{max-width:760px}.empty-state form{margin-top:22px}.empty-state p{max-width:700px}@media(max-width:850px){.metrics{grid-template-columns:repeat(2,1fr)}.dashboard-grid{grid-template-columns:1fr}.form-grid{grid-template-columns:1fr}.heading{display:block}.heading .status-pill{margin-top:12px}}@media(max-width:520px){.shell{margin-top:22px}.metrics{grid-template-columns:1fr}.top{padding:0 16px}}</style></head><body><header class="top"><span class="brand">CYBERSMA</span><span>Pulse</span>' + accountMenu + '</header><main class="shell"><div class="heading"><div><p class="eyebrow">Website Monitoring</p><h1>' + escapeHtml(model.workspace_name) + ' · Pulse</h1><p class="subtle">Workspace ' + escapeHtml(model.workspace_name) + ' · Pulse Website Monitoring</p></div>' + (monitor ? '<span class="status-pill ' + escapeHtml(monitor.status === 'up' ? 'resolved' : monitor.status === 'down' ? 'open' : '') + '">' + escapeHtml(status) + '</span>' : '') + '</div>' + dashboardMarkup + '</main><script>const form=document.querySelector("#config");form?.addEventListener("submit",async event=>{event.preventDefault();const message=document.querySelector("#message"),button=form.querySelector("button");button.disabled=true;message.textContent="Đang lưu…";try{const response=await fetch("/api/pulse/configure",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(Object.fromEntries(new FormData(form)))}),body=await response.json();if(!response.ok)throw new Error(body.message||"Không thể lưu cấu hình");message.textContent="Đã lưu cấu hình Pulse. Đang tải dashboard…";setTimeout(()=>location.reload(),500)}catch(error){message.textContent=error.message}finally{button.disabled=false}});document.querySelector("[data-logout]")?.addEventListener("click",async()=>{const button=document.querySelector("[data-logout]");button.disabled=true;button.textContent="Đang đăng xuất…";await fetch("/api/pulse/logout",{method:"POST",credentials:"same-origin"});location.href="/";});</script></body></html>';
}
async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'POST' && url.pathname === '/api/pulse/logout') return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': clearSessionCookie() } });
  const accessResponse = await exchangeAccess(request, env.DB);
  if (accessResponse) return accessResponse;
  const user = await currentUser(request, env.DB);
  if (!user) {
    const returnTo = new URL(request.url);
    returnTo.pathname = '/__sso_callback';
    returnTo.search = '';
    return Response.redirect(platformUrl(env) + '/api/auth/sso/start?return_to=' + encodeURIComponent(returnTo.toString()), 302);
  }
  const deployment = await findDeployment(request, env.DB, user.id, env);
  if (!deployment) return new Response('Pulse deployment không tồn tại', { status: 404 });
  const monitorRows = (await env.DB.prepare('SELECT id, name, url, interval_minutes, latency_threshold_ms, status, last_status_code, last_latency_ms, last_error, last_checked_at FROM monitors WHERE owner_user_id = ? AND (deployment_id = ? OR id = ?) ORDER BY created_at ASC').bind(user.id, deployment.id, deployment.monitor_id || '').all()).results || [];
  deployment.monitors = monitorRows;
  if (monitorRows.length) {
    const primary = monitorRows[0];
    deployment.monitor_id = primary.id;
    deployment.monitor_name = primary.name;
    deployment.monitor_url = primary.url;
    deployment.interval_minutes = primary.interval_minutes;
    deployment.latency_threshold_ms = primary.latency_threshold_ms;
    deployment.monitor_status = primary.status;
    deployment.last_status_code = primary.last_status_code;
    deployment.last_latency_ms = primary.last_latency_ms;
    deployment.last_error = primary.last_error;
    deployment.last_checked_at = primary.last_checked_at;
  }
  const checks = deployment.monitor_id ? (await env.DB.prepare('SELECT status, status_code, latency_ms, error_message, checked_at FROM monitor_checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT 20').bind(deployment.monitor_id).all()).results || [] : [];
  const incidents = deployment.monitor_id ? (await env.DB.prepare('SELECT status, severity, message, opened_at FROM monitor_incidents WHERE monitor_id = ? ORDER BY opened_at DESC LIMIT 10').bind(deployment.monitor_id).all()).results || [] : [];
  const dashboard = { checks, incidents };
  if (url.pathname === '/api/pulse') return json({ deployment: { id: deployment.id, status: deployment.status, workspace: deployment.workspace_slug }, monitor: deployment.monitor_id ? { id: deployment.monitor_id, name: deployment.monitor_name, url: deployment.monitor_url, intervalMinutes: deployment.interval_minutes, latencyThresholdMs: deployment.latency_threshold_ms } : null });
  if (request.method === 'POST' && url.pathname === '/api/pulse/configure') {
    const body = await request.json();
    const name = String(body.name || '').trim();
    const monitorId = String(body.monitorId || '').trim();
    const target = String(body.url || '').trim();
    const interval = Number(body.intervalMinutes);
    const latency = Number(body.latencyThresholdMs);
    if (!name || name.length > 120 || !/^https?:\/\//i.test(target) || target.length > 500 || ![5, 15, 60].includes(interval) || !Number.isInteger(latency) || latency < 300 || latency > 60000) return json({ message: 'Cấu hình Pulse không hợp lệ' }, 400);
    const now = Math.floor(Date.now() / 1000);
    const limitRow = await env.DB.prepare('SELECT json_extract(feature_json, \'$."monitoring.max_monitors"\') AS max_monitors FROM saas_licenses WHERE subscription_id = ?').bind(deployment.subscription_id).first();
    const monitorLimit = Number(limitRow?.max_monitors);
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS count FROM monitors WHERE owner_user_id = ? AND (deployment_id = ? OR id = ?)').bind(user.id, deployment.id, deployment.monitor_id || '').first();
    if (!monitorId && (!Number.isSafeInteger(monitorLimit) || Number(countRow?.count || 0) >= monitorLimit)) return json({ message: Number.isSafeInteger(monitorLimit) ? 'Gói hiện tại cho phép tối đa ' + monitorLimit + ' website' : 'Admin chưa cấu hình quota website cho gói Pulse' }, 409);
    if (monitorId) {
      await env.DB.prepare('UPDATE monitors SET name = ?, url = ?, interval_minutes = ?, latency_threshold_ms = ?, updated_at = ? WHERE id = ? AND owner_user_id = ? AND (deployment_id = ? OR id = ?)').bind(name, target, interval, latency, now, monitorId, user.id, deployment.id, deployment.monitor_id || '').run();
    } else {
      const newMonitorId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare('INSERT INTO monitors(id, owner_user_id, deployment_id, name, url, interval_minutes, latency_threshold_ms, enabled, status, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, \'unknown\', 0, ?, ?)').bind(newMonitorId, user.id, deployment.id, name, target, interval, latency, now, now),
        env.DB.prepare('UPDATE saas_deployments SET monitor_id = COALESCE(monitor_id, ?), updated_at = ? WHERE id = ? AND owner_user_id = ?').bind(newMonitorId, now, deployment.id, user.id),
      ]);
    }
    return json({ ok: true, monitorId });
  }
  deployment.user_name = user.name;
  deployment.user_email = user.email;
  return new Response(page(deployment, dashboard), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request, env) {
    if (!slugFromRequest(request, env)) return new Response('Not found', { status: 404 });
    try { return await handle(request, env); } catch (error) { return json({ message: error.message || 'Pulse runtime error' }, 500); }
  },
};

