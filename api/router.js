// ============================================================
// THE OCEAN SAFARI — backend consolidado em um único arquivo.
// Todas as rotas de /api/* passam por aqui (Vercel catch-all route).
// Isso existe num arquivo só de propósito: facilita publicar direto
// pelo site do GitHub no celular, sem precisar de várias pastas.
// ============================================================
//
// PRODUTOS (antes chamados de linhas Signature / Explorer)
// Hoje existe uma experiência de mar só: The Ocean Safari Alcatrazes, no
// Victory 300, que é gravado como line 'signature' no banco por
// compatibilidade com as saídas antigas. O scuba de Alcatrazes é line
// 'scuba', no mesmo barco, e nunca no mesmo dia do Alcatrazes.
// Linha 'explorer' está aposentada: o banco ainda lê as antigas, mas não
// se cria mais saída nova com ela. Ilhabela também não se cria mais: o
// destino de toda saída nova é Alcatrazes.
// Uma saída é identificada por DATA + LINHA, não só pela data.
// ============================================================
const crypto = require('crypto');
const { Pool } = require('pg');

// Precisa ser IDÊNTICA à TERMS_VERSION do booking.html. Sempre que o texto
// do Termo de Riscos ou da Política de Cancelamento mudar, suba os dois
// juntos — nunca altere o texto sem trocar a versão, ou o hash de aceites
// antigos deixa de corresponder ao texto que a pessoa realmente aceitou.
const TERMS_VERSION = '1.1';

const LINES = ['signature', 'explorer', 'scuba'];
const DEFAULT_LINE = 'signature';
// Linhas que não se cria mais. Ficam em LINES só para ler as saídas antigas.
const RETIRED_LINES = ['explorer'];
const DEFAULT_DESTINATION = 'Alcatrazes';

// Padrões de cada linha. Servem como fallback quando o admin cria uma
// saída sem informar tudo — evita cadastrar Explorer com preço e
// capacidade de Signature por esquecimento.
const LINE_DEFAULTS = {
  signature: { capacity: 10, price: 599, start: '06:00', end: '12:00' },
  explorer:  { capacity: 16, price: 499, start: '06:00', end: '12:00' },
  // Scuba de Alcatrazes: só mergulhadores avançados, mesmo barco da Signature.
  scuba:     { capacity: 8,  price: 1530, start: '07:00', end: '13:00' }
};
// Preço do scuba: sem equipamento. Aluguel de equipamento é um acréscimo por pessoa.
// Precisa ser igual ao SCUBA_PRICE e SCUBA_GEAR_SURCHARGE do booking.html.
const SCUBA_PRICE = 1530;
const SCUBA_GEAR_SURCHARGE = 250; // por pessoa, em reais

// Alcatrazes sai no barco da Signature, mas tem preço próprio.
// Precisa ser igual ao ALCATRAZES_PRICE do booking.html.
const ALCATRAZES_PRICE = 730;
// Alcatrazes sai uma hora depois do Safari de Ilhabela: 7h às 13h.
const ALCATRAZES_TIMES = { start: '07:00', end: '13:00' };
// Horário padrão de uma saída conforme linha e destino.
function defaultTimes(line, dest) {
  return isAlcatrazes(dest) ? ALCATRAZES_TIMES : { start: LINE_DEFAULTS[line].start, end: LINE_DEFAULTS[line].end };
}

// Uma saída que já tem gente pré-reservada ou confirmada não pode trocar
// de destino: quem reservou Ilhabela passaria a constar em Alcatrazes
// (ou o contrário) sem saber. Devolve true se a troca deve ser barrada.
async function destinationChangeBlocked(pool, date, line, newDest) {
  const { rows } = await pool.query(
    `SELECT destination, held, confirmed FROM trips WHERE date = $1 AND line = $2`, [date, line]
  );
  if (!rows.length) return false;
  const cur = rows[0];
  const changing = String(cur.destination || 'Ilhabela').trim().toLowerCase() !== String(newDest || 'Ilhabela').trim().toLowerCase();
  return changing && (Number(cur.held) > 0 || Number(cur.confirmed) > 0);
}
function isAlcatrazes(dest) { return String(dest || '').trim().toLowerCase() === 'alcatrazes'; }

// Scuba e Signature usam o mesmo barco (Victory 300). Não podem existir no mesmo dia.
// Explorer roda em outro barco, então não entra nessa regra.
async function boatConflict(pool, date, line) {
  if (line !== 'signature' && line !== 'scuba') return false;
  const other = line === 'scuba' ? 'signature' : 'scuba';
  const { rowCount } = await pool.query(
    `SELECT 1 FROM trips WHERE date = $1 AND line = $2 AND status = 'scheduled' LIMIT 1`, [date, other]
  );
  return rowCount > 0;
}

// Normaliza o que vier do cliente/admin. Qualquer coisa fora da lista
// vira null, e quem chamou decide se rejeita ou usa o padrão.
function normalizeLine(value, { fallback = null } = {}) {
  const v = String(value || '').trim().toLowerCase();
  if (LINES.includes(v)) return v;
  return fallback;
}

// Gera a "impressão digital" do aceite no servidor (nunca confiando em nada
// vindo do navegador do cliente). Amarra: versão do termo + CPF de quem
// assinou + nome digitado como assinatura + o instante exato do aceite.
// Isso é o que torna o comprovante confiável: ele não pode ser fabricado
// nem alterado por quem está preenchendo o formulário.
function generateAcceptanceHash({ termsVersion, cpf, signatureName, acceptedAt }) {
  const doc = String(cpf).toUpperCase().replace(/[^A-Z0-9:]/g, '');
  const raw = `${termsVersion}|${doc}|${signatureName.trim().toLowerCase()}|${acceptedAt}`;
  return 'sha256-' + crypto.createHash('sha256').update(raw).digest('hex');
}

// Equipamento de mergulho livre. Só existe nas saídas para Alcatrazes.
// Um kit por pessoa: máscara, snorkel, roupa de neoprene 2mm e nadadeira,
// por R$ 100. Cada kit conta uma peça de cada, então a quantidade de kits
// também diz quantas máscaras, snorkels, roupas e nadadeiras separar.
// O tamanho é ajustado na prova presencial, antes do embarque.
// Precisa ser igual ao GEAR_KIT_PRICE do booking.html.
const GEAR_KIT_PRICE = 100; // por kit, em reais

// O total é sempre recalculado aqui, a partir da quantidade de kits.
// Nunca se aceita um valor vindo do navegador: quem envia o pedido
// poderia simplesmente mandar zero.
function calcGearTotalCents(kits, line) {
  const unit = line === 'scuba' ? SCUBA_GEAR_SURCHARGE : GEAR_KIT_PRICE;
  return Number(kits || 0) * unit * 100;
}

// Máscara e snorkel ganharam colunas próprias depois que o banco já
// existia. Em vez de pedir para rodar SQL na mão no Neon, o servidor
// cria as colunas sozinho na primeira vez (IF NOT EXISTS: rodar de novo
// não faz nada). Se por algum motivo não conseguir, a reserva continua
// funcionando, só sem gravar máscara e snorkel.
let gearColumnsReady = null;
function ensureGearColumns(pool) {
  if (!gearColumnsReady) {
    gearColumnsReady = pool.query(
      `ALTER TABLE holds ADD COLUMN IF NOT EXISTS gear_masks INTEGER NOT NULL DEFAULT 0,
                         ADD COLUMN IF NOT EXISTS gear_snorkels INTEGER NOT NULL DEFAULT 0`
    ).then(() => true).catch((err) => { console.error('ensureGearColumns', err); gearColumnsReady = null; return false; });
  }
  return gearColumnsReady;
}

// O documento do responsável pode ser "PASSPORT:XXXXXXXX" (até 29
// caracteres), não só um CPF. Se a coluna foi criada curta (ex.: 14, o
// tamanho de um CPF com pontos), a reserva de estrangeiro falha ao gravar.
// Aqui ela é alargada uma vez, só se for curta demais. Trocar varchar por
// text não reescreve a tabela nem perde dados.
let docColumnReady = null;
function ensureDocColumn(pool) {
  if (!docColumnReady) {
    docColumnReady = pool.query(
      `SELECT character_maximum_length AS len FROM information_schema.columns
        WHERE table_name = 'holds' AND column_name = 'responsible_cpf'`
    ).then(async ({ rows }) => {
      const len = rows.length ? rows[0].len : null;
      if (len != null && Number(len) < 40) {
        await pool.query(`ALTER TABLE holds ALTER COLUMN responsible_cpf TYPE TEXT`);
      }
      return true;
    }).catch((err) => { console.error('ensureDocColumn', err); docColumnReady = null; return false; });
  }
  return docColumnReady;
}

// Resumo seguro de um erro do Postgres: código, tabela, coluna e regra
// que falhou. Vai na resposta de erro para o motivo real aparecer na tela
// do cliente e do admin, em vez de um "erro interno" sem pista nenhuma.
function pgErrorInfo(err) {
  if (!err) return null;
  const out = {};
  ['code', 'table', 'column', 'constraint', 'dataType'].forEach((k) => { if (err[k]) out[k] = String(err[k]); });
  if (err.message) out.message = String(err.message).slice(0, 200);
  return out;
}

// Normaliza uma quantidade de peças: inteiro entre 0 e o número de
// participantes da reserva. Alugar 5 neoprenes para 2 pessoas não faz
// sentido e provavelmente é erro ou tentativa de burlar o total.
function normalizeGearQty(value, maxQty) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, maxQty);
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Colunas gravadas em toda pré-reserva. Ficam aqui fora para o
// diagnóstico do admin (/api/admin/diag) testar exatamente a mesma gravação.
const HOLD_BASE_COLS = `code, trip_date, trip_line, qty, status, responsible_name, responsible_email, responsible_phone,
         responsible_cpf, participants, health_answer, health_note, health_consent, terms_version,
         terms_accepted_at, terms_document_hash, accept_ip, accept_user_agent, expires_at,
         gear_wetsuits, gear_fins, gear_total_cents`;
const HOLD_BASE_PARAMS = `$1,$2,$3,$4,'AGUARDANDO_CONTATO',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21`;

// ---------- Banco de dados ----------
let pool;
function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não configurada.');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5 });
  }
  return pool;
}

// ---------- Sessão de admin (cookie assinado, sem dependências extras) ----------
const SECRET = process.env.ADMIN_SESSION_SECRET || 'dev-only-change-me';
const SESSION_MAX_AGE = 8 * 60 * 60; // 8 horas

function b64url(buf) { return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function fromB64url(str) { return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }

function signSession(payloadObj) {
  const payload = { ...payloadObj, exp: Date.now() + SESSION_MAX_AGE * 1000 };
  const json = b64url(Buffer.from(JSON.stringify(payload)));
  const sig = b64url(crypto.createHmac('sha256', SECRET).update(json).digest());
  return `${json}.${sig}`;
}
function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [json, sig] = token.split('.');
  const expected = b64url(crypto.createHmac('sha256', SECRET).update(json).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(fromB64url(json).toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}
function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}
function requireAdmin(req) {
  const session = verifySession(parseCookies(req).admin_session);
  return !!(session && session.role === 'admin');
}
function setAdminCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production';
  const parts = [`admin_session=${token}`, 'HttpOnly', 'Path=/', 'SameSite=Strict', `Max-Age=${SESSION_MAX_AGE}`];
  if (isProd) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearAdminCookie(res) {
  res.setHeader('Set-Cookie', 'admin_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0');
}

// ---------- Body helper ----------
function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.length) { try { return JSON.parse(req.body); } catch { return {}; } }
  return {};
}

// ---------- Settings (prazo da pré-reserva configurável) ----------
async function getHoldMinutes(pool) {
  try {
    const { rows } = await pool.query(`SELECT value FROM settings WHERE key = 'hold_duration_minutes'`);
    const n = rows.length ? Number(rows[0].value) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 120;
  } catch { return 120; }
}

// ---------- Util ----------
function genCode(year, n) { return `OCS-${year}-${String(n).padStart(5, '0')}`; }
function isValidCpfFormat(cpf) { return String(cpf || '').replace(/\D/g, '').length === 11; }

// Quem não tem CPF (estrangeiro) informa o número do passaporte. Ele é
// gravado com o prefixo PASSPORT: para o admin distinguir do CPF.
function documentFromResponsible(resp) {
  if (resp && resp.foreign === true) {
    const pass = String(resp.passport || '').toUpperCase().replace(/[\s.-]/g, '');
    if (!/^[A-Z0-9]{5,20}$/.test(pass)) return { ok: false, error: 'invalid_passport_format' };
    return { ok: true, doc: 'PASSPORT:' + pass };
  }
  if (!resp || !resp.cpf) return { ok: false, error: 'missing_responsible_data' };
  if (!isValidCpfFormat(resp.cpf)) return { ok: false, error: 'invalid_cpf_format' };
  return { ok: true, doc: resp.cpf };
}
function dateStr(v) { return v instanceof Date ? v.toISOString().slice(0, 10) : v; }

const VALID_STATUSES = ['AGUARDANDO_CONTATO', 'AGUARDANDO_PAGAMENTO', 'CONFIRMADA', 'CANCELADA', 'EXPIRADA'];
const ACTIVE_STATUSES = ['AGUARDANDO_CONTATO', 'AGUARDANDO_PAGAMENTO'];

// ============================================================
// ROTAS PÚBLICAS
// ============================================================

async function tripsGet(req, res) {
  const pool = getPool();
  const from = req.query.from || new Date().toISOString().slice(0, 10);
  const to = req.query.to;
  // ?line=explorer filtra uma linha só. Sem o parâmetro, devolve todas —
  // que é o que o calendário do site usa, para mostrar num mesmo dia o
  // que está disponível em cada linha.
  const lineFilter = normalizeLine(req.query.line);

  const params = [from];
  let sql = `SELECT date, line, destination, start_time, end_time, meeting_point,
                    price_cents, capacity, confirmed, held, status
             FROM trips WHERE date >= $1`;
  if (to) { params.push(to); sql += ` AND date <= $${params.length}`; }
  if (lineFilter) { params.push(lineFilter); sql += ` AND line = $${params.length}`; }
  sql += ' ORDER BY date ASC, line ASC';

  const { rows } = await pool.query(sql, params);
  const trips = rows.map((t) => ({
    date: dateStr(t.date), line: t.line, destination: t.destination || 'Ilhabela',
    start: t.start_time, end: t.end_time, point: t.meeting_point,
    price: t.price_cents / 100, capacity: t.capacity,
    available: t.status === 'blocked' ? 0 : Math.max(0, t.capacity - t.confirmed - t.held),
    status: t.status
  }));
  res.status(200).json({ trips });
}

async function holdsPost(req, res) {
  const body = readBody(req);
  const { date, qty, responsible, participants, healthAnswer, healthNote, healthConsent, signatureName } = body;

  if (!date || !qty || !Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'invalid_date_or_qty' });

  // Sem linha válida não dá para saber qual saída reservar: duas podem
  // existir na mesma data. Reservas antigas eram todas Signature, então
  // é esse o padrão quando o campo não vem.
  const line = normalizeLine(body.line, { fallback: DEFAULT_LINE });

  if (!responsible || !responsible.name || !responsible.phone) return res.status(400).json({ error: 'missing_responsible_data' });
  const docInfo = documentFromResponsible(responsible);
  if (!docInfo.ok) return res.status(400).json({ error: docInfo.error });
  if (healthConsent !== true) return res.status(400).json({ error: 'health_consent_required' });

  // A assinatura eletrônica exige que a pessoa digite o próprio nome de novo,
  // de forma deliberada, e que bata com o nome informado como responsável.
  // Isso é verificado aqui no servidor, não só na tela — o cliente não pode
  // simplesmente pular essa etapa.
  if (!signatureName || !signatureName.trim()) return res.status(400).json({ error: 'signature_required' });
  if (normalizeName(signatureName) !== normalizeName(responsible.name)) {
    return res.status(400).json({ error: 'signature_mismatch' });
  }

  const acceptedAt = new Date().toISOString();
  const documentHash = generateAcceptanceHash({
    termsVersion: TERMS_VERSION, cpf: docInfo.doc, signatureName, acceptedAt
  });

  const pool = getPool();
  const gearColsOk = await ensureGearColumns(pool);
  await ensureDocColumn(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const holdRes = await client.query(
      `UPDATE trips SET held = held + $1, updated_at = now()
       WHERE date = $2 AND line = $3 AND status = 'scheduled' AND (capacity - confirmed - held) >= $1
       RETURNING date, destination`, [qty, date, line]
    );
    if (holdRes.rowCount === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'not_enough_availability' }); }

    // Aluguel de equipamento só existe em Alcatrazes. Quem é a autoridade
    // sobre isso é a saída gravada no banco, não o que o formulário diz —
    // assim uma reserva de Ilhabela não vem com R$ 120 de aluguel colado.
    const destination = holdRes.rows[0].destination || 'Ilhabela';
    const gearAllowed = String(destination).toLowerCase() === 'alcatrazes';
    const gearIn = (body.gear && typeof body.gear === 'object') ? body.gear : {};
    const kits = gearAllowed ? normalizeGearQty(gearIn.kits, qty) : 0;
    // Cada kit é uma máscara, um snorkel, uma roupa 2mm e uma nadadeira.
    // No scuba o equipamento é outro (colete, roupa, regulador, nadadeira):
    // por isso as colunas de máscara/snorkel ficam zeradas e só o total vale.
    const isScuba = line === 'scuba';
    const gear = isScuba
      ? { masks: 0, snorkels: 0, wetsuits: 0, fins: 0 }
      : { masks: kits, snorkels: kits, wetsuits: kits, fins: kits };
    const gearTotalCents = calcGearTotalCents(kits, line);

    const seqRes = await client.query(`SELECT nextval('hold_code_seq') AS n`);
    const year = new Date(`${date}T00:00:00Z`).getUTCFullYear();
    const code = genCode(year, seqRes.rows[0].n);
    const holdMinutes = await getHoldMinutes(pool);
    const expiresAt = new Date(Date.now() + holdMinutes * 60 * 1000);
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const ua = req.headers['user-agent'] || '';

    const baseValues = [code, date, line, qty, responsible.name, responsible.email || null, responsible.phone, docInfo.doc,
      JSON.stringify(participants || []), healthAnswer === true, healthNote || null, healthConsent === true,
      TERMS_VERSION, acceptedAt, documentHash, ip, ua, expiresAt,
      gear.wetsuits, gear.fins, gearTotalCents];
    const baseCols = HOLD_BASE_COLS, baseParams = HOLD_BASE_PARAMS;
    const insertRes = gearColsOk
      ? await client.query(
          `INSERT INTO holds (${baseCols}, gear_masks, gear_snorkels) VALUES (${baseParams},$22,$23) RETURNING code, expires_at`,
          [...baseValues, gear.masks, gear.snorkels])
      : await client.query(
          `INSERT INTO holds (${baseCols}) VALUES (${baseParams}) RETURNING code, expires_at`, baseValues);
    await client.query('COMMIT');
    res.status(201).json({
      code: insertRes.rows[0].code, expiresAt: insertRes.rows[0].expires_at, line,
      gear: { ...gear, total: gearTotalCents / 100 },
      status: 'AGUARDANDO_CONTATO'
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); console.error('holdsPost', err);
    res.status(500).json({ error: 'internal_error', detail: pgErrorInfo(err) });
  } finally { client.release(); }
}

async function holdsStatusGet(req, res) {
  const code = String(req.query.code || '').trim().toUpperCase();
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!code) return res.status(400).json({ error: 'missing_code' });
  if (!email) return res.status(400).json({ error: 'missing_email' });
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT code, trip_date, trip_line, qty, status, expires_at, responsible_email FROM holds WHERE code = $1`, [code]
  );
  if (!rows.length) return res.status(404).json({ error: 'not_found' });
  const h = rows[0];
  // Reservas do fluxo público sempre têm e-mail cadastrado: exige que bata.
  // Reservas manuais (fechadas por WhatsApp) podem não ter e-mail; nesse
  // caso não há o que conferir, então não bloqueia a consulta.
  if (h.responsible_email && h.responsible_email.trim().toLowerCase() !== email) {
    return res.status(404).json({ error: 'not_found' });
  }
  res.status(200).json({
    code: h.code, date: dateStr(h.trip_date), line: h.trip_line || DEFAULT_LINE,
    qty: h.qty, status: h.status, expiresAt: h.expires_at
  });
}

// ============================================================
// ROTAS ADMIN (todas exigem sessão válida)
// ============================================================

async function adminLoginPost(req, res) {
  const { password } = readBody(req);
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return res.status(500).json({ error: 'admin_password_not_configured' });
  const a = Buffer.from(String(password || '').trim()), b = Buffer.from(String(expected).trim());
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: 'invalid_password' });
  setAdminCookie(res, signSession({ role: 'admin' }));
  res.status(200).json({ ok: true });
}
async function adminLogoutPost(req, res) { clearAdminCookie(res); res.status(200).json({ ok: true }); }
async function adminSessionGet(req, res) { requireAdmin(req) ? res.status(200).json({ ok: true }) : res.status(401).json({ ok: false }); }

async function adminSettings(req, res) {
  const pool = getPool();
  if (req.method === 'GET') return res.status(200).json({ holdMinutes: await getHoldMinutes(pool) });
  if (req.method === 'PATCH') {
    const { holdMinutes } = readBody(req);
    const n = Number(holdMinutes);
    if (!Number.isFinite(n) || n < 5 || n > 1440) return res.status(400).json({ error: 'invalid_hold_minutes' });
    await pool.query(`INSERT INTO settings (key, value) VALUES ('hold_duration_minutes', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(n)]);
    return res.status(200).json({ ok: true, holdMinutes: n });
  }
  res.status(405).json({ error: 'method_not_allowed' });
}

async function adminTrips(req, res) {
  const pool = getPool();
  if (req.method === 'GET') {
    const { rows } = await pool.query(`SELECT * FROM trips ORDER BY date ASC, line ASC`);
    return res.status(200).json({
      trips: rows.map((t) => ({
        date: dateStr(t.date), line: t.line, destination: t.destination || 'Ilhabela',
        start: t.start_time, end: t.end_time, point: t.meeting_point,
        price: t.price_cents / 100, capacity: t.capacity, confirmed: t.confirmed, held: t.held, status: t.status
      }))
    });
  }
  if (req.method === 'POST') {
    const body = readBody(req);
    const { date, capacity, start, end, point, price, destination } = body;
    const line = normalizeLine(body.line, { fallback: DEFAULT_LINE });
    if (!date) return res.status(400).json({ error: 'missing_or_invalid_fields' });
    if (RETIRED_LINES.includes(line)) return res.status(400).json({ error: 'line_retired' });

    const defaults = LINE_DEFAULTS[line];
    const cap = Number(capacity) > 0 ? Number(capacity) : defaults.capacity;
    const dest = String(destination || DEFAULT_DESTINATION).trim() || DEFAULT_DESTINATION;
    const fallbackPrice = line === 'scuba' ? SCUBA_PRICE : (isAlcatrazes(dest) ? ALCATRAZES_PRICE : defaults.price);
    if (!isAlcatrazes(dest)) {
      return res.status(400).json({ error: 'only_alcatrazes_offered' });
    }
    const priceValue = Number(price) > 0 ? Number(price) : fallbackPrice;

    // Alcatrazes é destino exclusivo da Signature: exige condutor
    // credenciado pelo ICMBio, que é o Daniel. Barrar aqui evita que a
    // saída seja cadastrada errada e apareça à venda por engano.
    if (dest.toLowerCase() === 'alcatrazes' && line === 'explorer') {
      return res.status(400).json({ error: 'alcatrazes_requires_signature' });
    }
    if (line === 'scuba' && dest.toLowerCase() !== 'alcatrazes') {
      return res.status(400).json({ error: 'scuba_requires_alcatrazes' });
    }
    if (await boatConflict(pool, date, line)) {
      return res.status(409).json({ error: 'boat_conflict' });
    }
    if (await destinationChangeBlocked(pool, date, line, dest)) {
      return res.status(409).json({ error: 'trip_has_bookings_destination_change' });
    }
    const times = defaultTimes(line, dest);

    await pool.query(
      `INSERT INTO trips (date, line, destination, start_time, end_time, meeting_point, price_cents, capacity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (date, line) DO UPDATE SET capacity=EXCLUDED.capacity, start_time=EXCLUDED.start_time,
         end_time=EXCLUDED.end_time, meeting_point=EXCLUDED.meeting_point, destination=EXCLUDED.destination,
         price_cents=EXCLUDED.price_cents, updated_at=now()`,
      [date, line, dest, start || times.start, end || times.end,
        point || 'Píer da Vila, R. Dr. Carvalho, 184-264, Ilhabela', Math.round(priceValue * 100), cap]
    );
    return res.status(201).json({ ok: true, line });
  }
  if (req.method === 'PATCH') {
    const body = readBody(req);
    const { date, capacity, price, status, destination } = body;
    const line = normalizeLine(body.line, { fallback: DEFAULT_LINE });
    if (!date) return res.status(400).json({ error: 'missing_date' });

    if (destination != null && !isAlcatrazes(destination)) {
      return res.status(400).json({ error: 'only_alcatrazes_offered' });
    }
    if (destination != null && await destinationChangeBlocked(pool, date, line, destination)) {
      return res.status(409).json({ error: 'trip_has_bookings_destination_change' });
    }

    const fields = [], values = []; let i = 1;
    if (capacity != null) { fields.push(`capacity = $${i++}`); values.push(capacity); }
    if (price != null) { fields.push(`price_cents = $${i++}`); values.push(Math.round(price * 100)); }
    if (destination != null) {
      fields.push(`destination = $${i++}`); values.push(String(destination));
      // Trocar o destino também troca o horário (Alcatrazes é 7h às 13h).
      const t = defaultTimes(line, destination);
      fields.push(`start_time = $${i++}`); values.push(t.start);
      fields.push(`end_time = $${i++}`); values.push(t.end);
    }
    if (status) {
      if (!['scheduled', 'blocked'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
      fields.push(`status = $${i++}`); values.push(status);
    }
    if (!fields.length) return res.status(400).json({ error: 'nothing_to_update' });
    values.push(date, line);
    const result = await pool.query(
      `UPDATE trips SET ${fields.join(', ')}, updated_at = now() WHERE date = $${i++} AND line = $${i}`, values
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'trip_not_found' });
    return res.status(200).json({ ok: true });
  }
  if (req.method === 'DELETE') {
    const body = readBody(req);
    const { date } = body;
    const line = normalizeLine(body.line, { fallback: DEFAULT_LINE });
    if (!date) return res.status(400).json({ error: 'missing_date' });
    const { rows } = await pool.query(`SELECT held, confirmed FROM trips WHERE date = $1 AND line = $2`, [date, line]);
    if (!rows.length) return res.status(404).json({ error: 'trip_not_found' });
    if (rows[0].held > 0 || rows[0].confirmed > 0) return res.status(409).json({ error: 'trip_has_active_bookings' });
    await pool.query(`DELETE FROM trips WHERE date = $1 AND line = $2`, [date, line]);
    return res.status(200).json({ ok: true });
  }
  res.status(405).json({ error: 'method_not_allowed' });
}

async function adminTripsBulkPost(req, res) {
  // Criar em lote está desligado. Alcatrazes depende de autorização do
  // ICMBio, data a data, e Ilhabela saiu da venda. Toda saída nova é
  // cadastrada uma a uma, no formulário "+ Nova saída".
  return res.status(400).json({ error: 'bulk_retired' });
}

async function adminHoldsGet(req, res) {
  const pool = getPool();
  await ensureGearColumns(pool);
  const { rows } = await pool.query(`SELECT * FROM holds ORDER BY created_at DESC LIMIT 500`);
  res.status(200).json({
    holds: rows.map((h) => ({
      code: h.code, date: dateStr(h.trip_date), line: h.trip_line || DEFAULT_LINE, qty: h.qty, status: h.status,
      responsible: { name: h.responsible_name, email: h.responsible_email, phone: h.responsible_phone, cpf: h.responsible_cpf },
      participants: h.participants, healthAnswer: h.health_answer, healthNote: h.health_note,
      gear: { masks: h.gear_masks || 0, snorkels: h.gear_snorkels || 0, wetsuits: h.gear_wetsuits || 0, fins: h.gear_fins || 0, total: (h.gear_total_cents || 0) / 100 },
      termsVersion: h.terms_version, termsAcceptedAt: h.terms_accepted_at, documentHash: h.terms_document_hash,
      acceptIp: h.accept_ip, acceptUserAgent: h.accept_user_agent, createdAt: h.created_at, expiresAt: h.expires_at,
      confirmedAt: h.confirmed_at, cancelledAt: h.cancelled_at, adminNotes: h.admin_notes
    }))
  });
}

async function adminHoldsActionPost(req, res) {
  const { code, action, hours, status } = readBody(req);
  if (!code || !action) return res.status(400).json({ error: 'missing_fields' });
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM holds WHERE code = $1 FOR UPDATE`, [String(code).toUpperCase()]);
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }
    const hold = rows[0];
    // A saída a devolver/ocupar é sempre a da MESMA linha da reserva.
    // Sem isso, confirmar uma reserva Explorer daria baixa na vaga da
    // Signature do mesmo dia, e as duas contagens ficariam erradas.
    const holdLine = hold.trip_line || DEFAULT_LINE;

    if (action === 'confirm') {
      if (!ACTIVE_STATUSES.includes(hold.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'invalid_state', current: hold.status }); }
      await client.query(`UPDATE trips SET held = GREATEST(held - $1, 0), confirmed = confirmed + $1, updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      await client.query(`UPDATE holds SET status = 'CONFIRMADA', confirmed_at = now() WHERE code = $1`, [hold.code]);
    } else if (action === 'cancel') {
      if (hold.status === 'CONFIRMADA') await client.query(`UPDATE trips SET confirmed = GREATEST(confirmed - $1, 0), updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      else if (ACTIVE_STATUSES.includes(hold.status)) await client.query(`UPDATE trips SET held = GREATEST(held - $1, 0), updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      await client.query(`UPDATE holds SET status = 'CANCELADA', cancelled_at = now() WHERE code = $1`, [hold.code]);
    } else if (action === 'extend') {
      if (!ACTIVE_STATUSES.includes(hold.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'invalid_state', current: hold.status }); }
      const addHours = Number(hours) > 0 ? Number(hours) : 2;
      await client.query(`UPDATE holds SET expires_at = expires_at + ($1 || ' hours')::interval WHERE code = $2`, [addHours, hold.code]);
    } else if (action === 'set_status') {
      if (!VALID_STATUSES.includes(status)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'invalid_status' }); }
      const wasActive = ACTIVE_STATUSES.includes(hold.status), wasConfirmed = hold.status === 'CONFIRMADA';
      const willBeActive = ACTIVE_STATUSES.includes(status), willBeConfirmed = status === 'CONFIRMADA';
      if (wasConfirmed && !willBeConfirmed) await client.query(`UPDATE trips SET confirmed = GREATEST(confirmed - $1, 0), updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      if (wasActive && !willBeActive) await client.query(`UPDATE trips SET held = GREATEST(held - $1, 0), updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      if (!wasConfirmed && willBeConfirmed) await client.query(`UPDATE trips SET confirmed = confirmed + $1, updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      if (!wasActive && willBeActive) await client.query(`UPDATE trips SET held = held + $1, updated_at = now() WHERE date = $2 AND line = $3`, [hold.qty, hold.trip_date, holdLine]);
      await client.query(`UPDATE holds SET status = $1 WHERE code = $2`, [status, hold.code]);
    } else { await client.query('ROLLBACK'); return res.status(400).json({ error: 'unknown_action' }); }

    await client.query('COMMIT');
    res.status(200).json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK'); console.error('adminHoldsActionPost', err);
    res.status(500).json({ error: 'internal_error' });
  } finally { client.release(); }
}

async function adminHoldsManualPost(req, res) {
  const body = readBody(req);
  const { date, qty, responsible, adminNotes } = body;
  const line = normalizeLine(body.line, { fallback: DEFAULT_LINE });
  if (!date || !qty || !Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'invalid_date_or_qty' });
  if (!responsible || !responsible.name || !responsible.phone) return res.status(400).json({ error: 'missing_responsible_data' });

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE trips SET confirmed = confirmed + $1, updated_at = now()
       WHERE date = $2 AND line = $3 AND (capacity - confirmed - held) >= $1 RETURNING date`, [qty, date, line]
    );
    if (upd.rowCount === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'not_enough_availability' }); }

    const seqRes = await client.query(`SELECT nextval('hold_code_seq') AS n`);
    const year = new Date(`${date}T00:00:00Z`).getUTCFullYear();
    const code = genCode(year, seqRes.rows[0].n);

    const insertRes = await client.query(
      `INSERT INTO holds (code, trip_date, trip_line, qty, status, responsible_name, responsible_email, responsible_phone,
         responsible_cpf, terms_version, terms_accepted_at, expires_at, confirmed_at, admin_notes)
       VALUES ($1,$2,$3,$4,'CONFIRMADA',$5,$6,$7,$8,'MANUAL', now(), now(), now(), $9) RETURNING code`,
      [code, date, line, qty, responsible.name, responsible.email || null, responsible.phone, responsible.cpf || null,
        adminNotes || 'Reserva fechada diretamente pelo WhatsApp e lançada manualmente pelo admin.']
    );
    await client.query('COMMIT');
    res.status(201).json({ code: insertRes.rows[0].code, line, status: 'CONFIRMADA' });
  } catch (err) {
    await client.query('ROLLBACK'); console.error('adminHoldsManualPost', err);
    res.status(500).json({ error: 'internal_error' });
  } finally { client.release(); }
}

// ============================================================
// Aplica um preço novo a todas as saídas FUTURAS de uma linha + destino.
// Saídas que já têm alguém pré-reservado ou confirmado ficam como estão:
// quem reservou foi informado do preço antigo, e mudar por baixo dos panos
// seria cobrar diferente do combinado. O painel lista essas datas para o
// Daniel decidir uma a uma.
// ============================================================
async function adminTripsRepricePost(req, res) {
  const body = readBody(req);
  const line = normalizeLine(body.line);
  if (!line) return res.status(400).json({ error: 'invalid_line' });
  const dest = String(body.destination || 'Ilhabela').trim() || 'Ilhabela';
  const price = Number(body.price);
  if (!(price > 0)) return res.status(400).json({ error: 'invalid_price' });
  const priceCents = Math.round(price * 100);

  const pool = getPool();
  const updated = await pool.query(
    `UPDATE trips SET price_cents = $1, updated_at = now()
     WHERE date >= CURRENT_DATE AND line = $2 AND LOWER(COALESCE(destination, 'Ilhabela')) = LOWER($3)
       AND held = 0 AND confirmed = 0 AND price_cents <> $1`,
    [priceCents, line, dest]
  );
  const kept = await pool.query(
    `SELECT date FROM trips
     WHERE date >= CURRENT_DATE AND line = $2 AND LOWER(COALESCE(destination, 'Ilhabela')) = LOWER($3)
       AND (held > 0 OR confirmed > 0) AND price_cents <> $1
     ORDER BY date ASC`,
    [priceCents, line, dest]
  );
  // Horário não é preço combinado: corrige em todas as saídas futuras,
  // inclusive as que já têm reserva, para o calendário mostrar o certo.
  const t = defaultTimes(line, dest);
  const timesFixed = await pool.query(
    `UPDATE trips SET start_time = $1, end_time = $2, updated_at = now()
     WHERE date >= CURRENT_DATE AND line = $3 AND LOWER(COALESCE(destination, 'Ilhabela')) = LOWER($4)
       AND (start_time IS DISTINCT FROM $1 OR end_time IS DISTINCT FROM $2)`,
    [t.start, t.end, line, dest]
  );
  res.status(200).json({ ok: true, updated: updated.rowCount, timesFixed: timesFixed.rowCount, keptWithBookings: kept.rows.map((r) => dateStr(r.date)) });
}

// ============================================================
// CRON — expira pré-reservas vencidas
// ============================================================
async function cronExpire(req, res) {
  if (process.env.CRON_SECRET) {
    if (req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT code, trip_date, trip_line, qty FROM holds WHERE status IN ('AGUARDANDO_CONTATO','AGUARDANDO_PAGAMENTO') AND expires_at < now() FOR UPDATE`
    );
    for (const h of rows) {
      await client.query(
        `UPDATE trips SET held = GREATEST(held - $1, 0), updated_at = now() WHERE date = $2 AND line = $3`,
        [h.qty, h.trip_date, h.trip_line || DEFAULT_LINE]
      );
      await client.query(`UPDATE holds SET status = 'EXPIRADA' WHERE code = $1`, [h.code]);
    }
    await client.query('COMMIT');
    res.status(200).json({ expired: rows.length, codes: rows.map((r) => r.code) });
  } catch (err) {
    await client.query('ROLLBACK'); console.error('cronExpire', err);
    res.status(500).json({ error: 'internal_error' });
  } finally { client.release(); }
}

// ============================================================
// DIAGNÓSTICO (admin): testa a gravação de uma pré-reserva de verdade,
// numa saída aberta, e DESFAZ tudo no fim (ROLLBACK). Nada fica gravado e
// nenhuma vaga é ocupada. Serve para descobrir na hora por que uma reserva
// falha, abrindo /api/admin/diag no navegador depois de entrar no Admin.
// ============================================================
async function adminDiagGet(req, res) {
  const pool = getPool();
  const report = { steps: [] };
  const step = (name, ok, extra) => report.steps.push({ name, ok, ...(extra || {}) });
  try { await pool.query('SELECT 1'); step('banco_conecta', true); }
  catch (err) { step('banco_conecta', false, { detail: pgErrorInfo(err) }); return res.status(200).json(report); }

  step('colunas_mascara_snorkel', await ensureGearColumns(pool));
  step('coluna_documento', await ensureDocColumn(pool));
  try {
    const { rows } = await pool.query(
      `SELECT column_name, data_type, character_maximum_length AS len, is_nullable
         FROM information_schema.columns WHERE table_name = 'holds' ORDER BY ordinal_position`);
    report.holdsColumns = rows;
  } catch (err) { step('ler_colunas', false, { detail: pgErrorInfo(err) }); }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: trips } = await client.query(
      `SELECT date, line, destination FROM trips
        WHERE status = 'scheduled' AND date >= CURRENT_DATE AND (capacity - confirmed - held) >= 1
        ORDER BY date ASC LIMIT 1`);
    if (!trips.length) { step('saida_aberta', false, { note: 'nenhuma saída futura com vaga' }); await client.query('ROLLBACK'); return res.status(200).json(report); }
    const t = trips[0];
    step('saida_aberta', true, { date: dateStr(t.date), line: t.line, destination: t.destination });
    await client.query(`UPDATE trips SET held = held + 1, updated_at = now() WHERE date = $1 AND line = $2`, [t.date, t.line]);
    step('ocupar_vaga', true);
    const seq = await client.query(`SELECT nextval('hold_code_seq') AS n`);
    step('sequencia_codigo', true);
    const acceptedAt = new Date().toISOString();
    const doc = 'PASSPORT:DIAGTESTE12345';
    const values = [genCode(new Date().getUTCFullYear(), seq.rows[0].n), dateStr(t.date), t.line || DEFAULT_LINE, 1,
      'Teste Diagnostico', 'diag@example.com', '11999999999', doc, JSON.stringify([]), false, null, true,
      TERMS_VERSION, acceptedAt, generateAcceptanceHash({ termsVersion: TERMS_VERSION, cpf: doc, signatureName: 'Teste Diagnostico', acceptedAt }),
      '0.0.0.0', 'diag', new Date(Date.now() + 60000), 1, 1, 10000];
    await client.query(`INSERT INTO holds (${HOLD_BASE_COLS}) VALUES (${HOLD_BASE_PARAMS})`, values);
    step('gravar_reserva', true);
    report.ok = true;
  } catch (err) {
    step('gravar_reserva', false, { detail: pgErrorInfo(err) });
    report.ok = false;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
  report.note = 'Teste desfeito: nenhuma reserva foi criada e nenhuma vaga ficou ocupada.';
  res.status(200).json(report);
}

// ============================================================
// ROTEADOR — decide qual função chamar a partir de /api/<segments>
// ============================================================
module.exports = async (req, res) => {
  try {
    const rawPath = req.query.path || '';
    const segments = String(rawPath).split('/').filter(Boolean);
    const path = '/' + segments.join('/');
    const method = req.method;

    // rotas públicas
    if (path === '/trips' && method === 'GET') return await tripsGet(req, res);
    if (path === '/holds' && method === 'POST') return await holdsPost(req, res);
    if (path === '/holds/status' && method === 'GET') return await holdsStatusGet(req, res);

    // rotas admin
    if (path === '/admin/login' && method === 'POST') return await adminLoginPost(req, res);
    if (path === '/admin/logout' && method === 'POST') return await adminLogoutPost(req, res);
    if (path === '/admin/session' && method === 'GET') return await adminSessionGet(req, res);

    if (path.startsWith('/admin/') && path !== '/admin/login') {
      if (!requireAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    }
    if (path === '/admin/settings') return await adminSettings(req, res);
    if (path === '/admin/trips') return await adminTrips(req, res);
    if (path === '/admin/trips/bulk' && method === 'POST') return await adminTripsBulkPost(req, res);
    if (path === '/admin/trips/reprice' && method === 'POST') return await adminTripsRepricePost(req, res);
    if (path === '/admin/holds' && method === 'GET') return await adminHoldsGet(req, res);
    if (path === '/admin/holds/action' && method === 'POST') return await adminHoldsActionPost(req, res);
    if (path === '/admin/holds/manual' && method === 'POST') return await adminHoldsManualPost(req, res);
    if (path === '/admin/diag' && method === 'GET') return await adminDiagGet(req, res);

    // cron (protegido por CRON_SECRET, não por sessão de admin)
    if (path === '/cron/expire') return await cronExpire(req, res);

    res.status(404).json({ error: 'not_found', path });
  } catch (err) {
    console.error('router error', err);
    if (!res.headersSent) res.status(500).json({ error: 'internal_error', detail: pgErrorInfo(err) });
  }
};
