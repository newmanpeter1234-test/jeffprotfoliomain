import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { put, list, del } from '@vercel/blob';

export const config = { maxDuration: 60 };
const MAX_PDF = 2.5 * 1024 * 1024;
const DOC_IDS = ['resume', 'cicsa', 'csa', 'experience'];
const hits = new Map();

function json(res, code, obj) { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); }
function sign(data) { return crypto.createHmac('sha256', process.env.SESSION_SECRET || 'dev').update(data).digest('base64url'); }
function makeCookie() { const exp = Date.now() + 8 * 3600e3; const p = Buffer.from(JSON.stringify({ exp })).toString('base64url'); return `${p}.${sign(p)}`; }
function authed(req) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('jeffsec_admin='));
  if (!c) return false;
  const [p, s] = c.slice(14).split('.');
  if (!p || !s || sign(p) !== s) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url')).exp > Date.now(); } catch { return false; }
}
function rateLimited(req) {
  const ip = (req.headers['x-forwarded-for'] || 'x').split(',')[0].trim();
  const now = Date.now(); const arr = (hits.get(ip) || []).filter(t => now - t < 15 * 60e3);
  arr.push(now); hits.set(ip, arr); return arr.length > 8;
}
async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > 4.4 * 1024 * 1024) throw new Error('too large'); chunks.push(ch); }
  return Buffer.concat(chunks);
}
// Basic PDF text extraction: inflate FlateDecode streams, pull Tj/TJ strings.
export function extractPdfText(buf) {
  let out = [];
  const s = buf.toString('latin1');
  let idx = 0;
  while (true) {
    const a = s.indexOf('stream', idx); if (a < 0) break;
    let start = a + 6; if (s[start] === '\r') start++; if (s[start] === '\n') start++;
    const b = s.indexOf('endstream', start); if (b < 0) break;
    const raw = buf.subarray(start, b);
    let dec = null;
    try { dec = zlib.inflateSync(raw); } catch { try { dec = zlib.inflateSync(raw.subarray(0, raw.length - 1)); } catch {} }
    const content = (dec ? dec.toString('latin1') : raw.toString('latin1'));
    // literal strings in Tj / TJ / '
    const re = /\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|\[(?:[^\]])*\]\s*TJ/g;
    let m;
    while ((m = re.exec(content))) {
      const parts = m[0].match(/\((?:\\.|[^\\()])*\)/g) || [];
      for (const p of parts) out.push(p.slice(1, -1).replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n').replace(/\\r/g, ''));
      out.push(' ');
    }
    // hex strings <...> Tj
    const hre = /<([0-9A-Fa-f\s]+)>\s*Tj/g;
    while ((m = hre.exec(content))) {
      const hex = m[1].replace(/\s/g, '');
      let t = '';
      for (let i = 0; i + 1 < hex.length; i += 2) t += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
      out.push(t, ' ');
    }
    idx = b + 9;
  }
  return out.join('').replace(/\u0000/g, '');
}
const ID_RULES = [
  ['QID', /\bQID\b\s*[:#]?\s*\d{6,}/i],
  ['Qatar ID', /Qatar\s*ID\s*[:#]?\s*\d{6,}/i],
  ['Passport No', /Passport\s*(No\.?|Number)?\s*[:#]?\s*[A-Z]?\d{6,}/i],
  ['National ID', /National\s*ID\s*[:#]?\s*\d{6,}/i],
  ['Emirates ID', /Emirates\s*ID\s*[:#]?\s*\d{6,}/i],
];
export function scanText(text) { return ID_RULES.filter(([, re]) => re.test(text)).map(([label]) => label); }

const MAX_VERSIONS = 7;
function docVersion(d){ return d ? { pdf:d.pdf, preview:d.preview||null, text:d.text||'', bytes:d.bytes||null, updatedAt:d.updatedAt||null, width:d.width||1489, height:d.height||2105 } : null; }
function normalizeDoc(d){
  if(!d) return d;
  let hist = Array.isArray(d.history) ? d.history.filter(v=>v?.pdf) : [];
  if(!hist.length && d.previous?.pdf) hist=[docVersion(d.previous)];
  // dedupe by pdf, exclude current, cap 6 previous (7 total)
  const seen=new Set([d.pdf]); hist=hist.filter(v=>!seen.has(v.pdf)&&seen.add(v.pdf)).slice(0,MAX_VERSIONS-1);
  return { ...docVersion(d), history:hist, previous:hist[0]||null };
}
function normalizeState(state){
  state.documents=state.documents||{}; state.settings=state.settings||{};
  for(const id of Object.keys(state.documents)) state.documents[id]=normalizeDoc(state.documents[id]);
  const st=state.settings;
  let ph=Array.isArray(st.photoHistory)?st.photoHistory.filter(v=>v?.url):[];
  if(!ph.length && st.photoPrevious?.url) ph=[st.photoPrevious];
  const seen=new Set([st.photo]); ph=ph.filter(v=>!seen.has(v.url)&&seen.add(v.url)).slice(0,MAX_VERSIONS-1);
  st.photoHistory=ph; st.photoPrevious=ph[0]||null;
  return state;
}

async function getState() {
  try {
    const { blobs } = await list({ prefix: 'admin/state', limit: 100 }); blobs.sort((a,b)=>new Date(b.uploadedAt)-new Date(a.uploadedAt));
    if (!blobs.length) return normalizeState({ documents: {}, settings: {}, backups: [] });
    const r = await fetch(blobs[0].url, { cache: 'no-store' });
    if (!r.ok) return normalizeState({ documents: {}, settings: {}, backups: [] });
    return normalizeState(await r.json());
  } catch { return normalizeState({ documents: {}, settings: {}, backups: [] }); }
}
async function saveState(state) {
  await put('admin/state-'+Date.now()+'.json', JSON.stringify(state), { access: 'public', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 0 });
}

async function listAll() {
  let cursor, blobs=[];
  do { const r=await list({prefix:'admin/',limit:1000,cursor}); blobs.push(...r.blobs); cursor=r.cursor; } while(cursor);
  return blobs;
}
function referencedUrls(state){
  const urls=new Set();
  for(const d of Object.values(state.documents||{})){
    if(d?.pdf)urls.add(d.pdf); if(d?.preview)urls.add(d.preview);
    for(const v of (d?.history||[])){ if(v?.pdf)urls.add(v.pdf); if(v?.preview)urls.add(v.preview); }
    if(d?.previous?.pdf)urls.add(d.previous.pdf); if(d?.previous?.preview)urls.add(d.previous.preview);
  }
  if(state.settings?.photo)urls.add(state.settings.photo);
  for(const v of (state.settings?.photoHistory||[])) if(v?.url)urls.add(v.url);
  if(state.settings?.photoPrevious?.url)urls.add(state.settings.photoPrevious.url);
  return urls;
}
async function cleanup(state){
  try{
    const blobs=await listAll();
    const keep=referencedUrls(state);
    const states=blobs.filter(b=>/admin\/state-\d+\.json$/.test(b.pathname)||b.pathname==='admin/state.json')
      .sort((a,b)=>new Date(b.uploadedAt)-new Date(a.uploadedAt));
    states.slice(0,2).forEach(b=>keep.add(b.url));
    const dead=blobs.filter(b=>!keep.has(b.url));
    if(dead.length) await del(dead.map(b=>b.url));
    return {deleted:dead.length, kept:blobs.length-dead.length};
  }catch{ return {deleted:0,kept:-1}; }
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'https://x');
  const action = url.searchParams.get('action') || '';
  try {
    if (req.method === 'GET' && action === 'state') {
      const state = await getState();
      return json(res, 200, { documents: state.documents || {}, settings: state.settings || {} });
    }
    if (req.method === 'POST' && action === 'login') {
      if (rateLimited(req)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const expected = process.env.ADMIN_PASSWORD || '';
      const a = crypto.createHash('sha256').update(String(body.password || '')).digest();
      const b = crypto.createHash('sha256').update(expected).digest();
      if (!expected || !crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'Wrong password' });
      res.setHeader('Set-Cookie', `jeffsec_admin=${makeCookie()}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${8 * 3600}`);
      return json(res, 200, { ok: true });
    }
    if (!authed(req)) return json(res, 401, { error: 'Login required' });
    if (req.method === 'POST' && action === 'logout') {
      res.setHeader('Set-Cookie', 'jeffsec_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && action === 'me') return json(res, 200, { ok: true });
    if (req.method === 'GET' && action === 'usage') {
      const blobs = await listAll();
      return json(res, 200, { files: blobs.length, bytes: blobs.reduce((a,b)=>a+(b.size||0),0),
        byType: blobs.reduce((a,b)=>{const k=b.pathname.includes('state')?'state':b.pathname.endsWith('.pdf')?'pdf':b.pathname.includes('photo')?'photo':'preview/other';a[k]=(a[k]||0)+1;return a;},{}) });
    }
    if (req.method === 'POST' && action === 'settings') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const state = await getState();
      state.settings = { ...(state.settings || {}), openToWork: !!body.openToWork, contactEmail: String(body.contactEmail || '').slice(0, 120), contactPhone: String(body.contactPhone || '').slice(0, 40) };
      await saveState(state); await cleanup(state);
      return json(res, 200, { ok: true, settings: state.settings });
    }
    if (req.method === 'POST' && action === 'upload') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const id = body.id;
      if (!DOC_IDS.includes(id)) return json(res, 400, { error: 'Unknown document' });
      const pdf = Buffer.from(body.pdfBase64 || '', 'base64');
      if (pdf.length < 100 || pdf.subarray(0, 4).toString() !== '%PDF') return json(res, 400, { error: 'PDF only' });
      if (pdf.length > MAX_PDF) return json(res, 413, { error: 'PDF too large (max 2.5 MB)' });
      const serverText = extractPdfText(pdf);
      const clientText = String(body.text || '').slice(0, 200000);
      const labels = [...new Set([...scanText(serverText), ...scanText(clientText)])];
      if (labels.length) return json(res, 422, { error: 'Blocked: ID details found', labels });
      const ts = Date.now();
      const pdfBlob = await put(`admin/${id}-${ts}.pdf`, pdf, { access: 'public', addRandomSuffix: false, contentType: 'application/pdf' });
      let previewUrl = null;
      if (body.previewBase64) {
        const png = Buffer.from(body.previewBase64, 'base64');
        if (png.length > 10 && png.length < 2 * 1024 * 1024) {
          const pb = await put(`admin/${id}-${ts}-preview.png`, png, { access: 'public', addRandomSuffix: false, contentType: 'image/png' });
          previewUrl = pb.url;
        }
      }
      const state = await getState();
      state.documents = state.documents || {};
      const old = state.documents[id] ? normalizeDoc(state.documents[id]) : null;
      const history = old ? [docVersion(old), ...(old.history||[])].slice(0, MAX_VERSIONS-1) : [];
      state.documents[id] = { pdf: pdfBlob.url, preview: previewUrl, text: clientText || serverText, bytes: pdf.length, updatedAt: ts, width: body.width || 1489, height: body.height || 2105, history, previous: history[0] || null };
      await saveState(state); await cleanup(state);
      return json(res, 200, { ok: true, document: state.documents[id] });
    }
    if (req.method === 'POST' && action === 'photo') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const img = Buffer.from(body.imageBase64 || '', 'base64');
      if (img.length < 100 || img.length > 2 * 1024 * 1024) return json(res, 400, { error: 'Image too large or empty' });
      const ts = Date.now();
      const blob = await put(`admin/photo-${ts}.png`, img, { access: 'public', addRandomSuffix: false, contentType: 'image/png' });
      const state = await getState();
      const oldPhoto = state.settings?.photo ? { url: state.settings.photo, updatedAt: state.settings.photoUpdatedAt || null, bytes: state.settings.photoBytes || null } : null;
      const photoHistory = [...(oldPhoto?[oldPhoto]:[]), ...(state.settings?.photoHistory||[])].slice(0, MAX_VERSIONS-1);
      state.settings = { ...(state.settings || {}), photo: blob.url, photoUpdatedAt: ts, photoBytes: img.length, photoHistory, photoPrevious: photoHistory[0] || null };
      await saveState(state); await cleanup(state);
      return json(res, 200, { ok: true, photo: blob.url });
    }
    if (req.method === 'POST' && action === 'restore') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const state = await getState();
      if (body.kind === 'photo') {
        const hist = state.settings?.photoHistory || [];
        const idx = body.url ? hist.findIndex(v=>v.url===body.url) : 0;
        if (idx < 0 || !hist[idx]?.url) return json(res, 400, { error: 'No previous photo to restore' });
        const target = hist[idx];
        const cur = { url: state.settings.photo, updatedAt: state.settings.photoUpdatedAt || null, bytes: state.settings.photoBytes || null };
        const photoHistory = [cur, ...hist.filter((_,i)=>i!==idx)].slice(0, MAX_VERSIONS-1);
        state.settings = { ...(state.settings || {}), photo: target.url, photoUpdatedAt: target.updatedAt, photoBytes: target.bytes || null, photoHistory, photoPrevious: photoHistory[0] || null };
        await saveState(state); await cleanup(state);
        return json(res, 200, { ok: true, photo: state.settings.photo, settings: state.settings });
      }
      const id = body.id;
      if (!DOC_IDS.includes(id)) return json(res, 400, { error: 'Unknown document' });
      const cur = state.documents?.[id] ? normalizeDoc(state.documents[id]) : null;
      const hist = cur?.history || [];
      const idx = body.pdf ? hist.findIndex(v=>v.pdf===body.pdf) : 0;
      if (!cur || idx < 0 || !hist[idx]?.pdf) return json(res, 400, { error: 'No previous version to restore' });
      const target = hist[idx];
      const history = [docVersion(cur), ...hist.filter((_,i)=>i!==idx)].slice(0, MAX_VERSIONS-1);
      state.documents[id] = { ...docVersion(target), history, previous: history[0] || null };
      await saveState(state); await cleanup(state);
      return json(res, 200, { ok: true, document: state.documents[id] });
    }
    return json(res, 404, { error: 'Unknown action' });
  } catch (e) {
    return json(res, 500, { error: String(e.message || e).slice(0, 200) });
  }
}
