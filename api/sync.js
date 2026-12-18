import { createHmac } from 'crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// 手動抓取指定帳號目前的回覆率並寫入指定日期（只接受來自 KPI 工具網站的請求）
//   POST /api/sync   body: { accts: ['E','F'], date: '2026-12-17' }

const ALLOWED_ORIGIN = 'https://muyocustomer.github.io';
const ACCTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const SHOPEE = 'https://partner.shopeemobile.com';

function initFirebase() {
  if (getApps().length > 0) return;
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}
const sign = (key, base) => createHmac('sha256', key).update(base).digest('hex');

async function refreshAccessToken(partnerId, partnerKey, shopId, refreshToken) {
  const ts = Math.floor(Date.now() / 1000);
  const s = sign(partnerKey, `${partnerId}/api/v2/auth/access_token/get${ts}`);
  const r = await fetch(`${SHOPEE}/api/v2/auth/access_token/get?partner_id=${partnerId}&timestamp=${ts}&sign=${s}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ partner_id: partnerId, shop_id: shopId, refresh_token: String(refreshToken).trim() }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error(`Refresh失敗: ${d.message || d.error || JSON.stringify(d).slice(0, 120)}`);
  return { accessToken: d.access_token, refreshToken: d.refresh_token || refreshToken };
}

async function getReplyRate(partnerId, partnerKey, shopId, accessToken) {
  const at = String(accessToken).trim();
  const ts = Math.floor(Date.now() / 1000);
  const s = sign(partnerKey, `${partnerId}/api/v2/account_health/get_shop_performance${ts}${at}${shopId}`);
  const r = await fetch(`${SHOPEE}/api/v2/account_health/get_shop_performance?partner_id=${partnerId}&timestamp=${ts}&sign=${s}&access_token=${encodeURIComponent(at)}&shop_id=${shopId}`);
  const d = await r.json();
  const metrics = d?.response?.shop_performance?.performance_metrics || d?.response?.metric_list || [];
  const m = metrics.find(x => x.metric_id === 11);
  if (!m) throw new Error(`找不到回覆率 (${d?.message || d?.error || 'no metric'})`);
  return parseFloat(parseFloat(m.current_period).toFixed(2));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (req.headers.origin !== ALLOWED_ORIGIN) return res.status(403).json({ error: 'forbidden' });

  const { accts, date } = req.body || {};
  if (!Array.isArray(accts) || accts.length === 0 || !accts.every(a => ACCTS.includes(a))) {
    return res.status(400).json({ error: '帳號代號不正確' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: '日期格式不正確' });
  const ageDays = (Date.now() - Date.parse(date + 'T00:00:00+08:00')) / 86400000;
  if (!(ageDays > -1 && ageDays < 4)) return res.status(400).json({ error: '只能寫入最近幾天的日期' });

  try {
    initFirebase();
    const db = getFirestore();
    const tokenDoc = db.collection('shopee_tokens').doc('accounts');
    const partnerId = parseInt(process.env.SHOPEE_PARTNER_ID);
    const partnerKey = process.env.SHOPEE_PARTNER_KEY;
    const snap = await tokenDoc.get();
    const store = snap.exists ? snap.data() : {};

    const results = {};
    const errors = {};
    for (const acct of [...new Set(accts)]) {
      try {
        const rec = store[acct];
        if (!rec || !rec.refreshToken) throw new Error('尚未授權');
        const shopId = Number(rec.shopId);
        // access token 4 小時有效；3 小時內剛換過的就直接用，避免多餘的 refresh
        const fresh = rec.updatedAt && (Date.now() - Date.parse(rec.updatedAt)) < 3 * 3600 * 1000 && rec.accessToken;
        let accessToken = rec.accessToken;
        if (!fresh) {
          const t = await refreshAccessToken(partnerId, partnerKey, shopId, rec.refreshToken);
          accessToken = t.accessToken;
          await tokenDoc.set({ [acct]: { shopId, accessToken, refreshToken: t.refreshToken, updatedAt: new Date().toISOString() } }, { merge: true });
        }
        results[acct] = await getReplyRate(partnerId, partnerKey, shopId, accessToken);
      } catch (e) {
        errors[acct] = e.message;
      }
    }

    if (Object.keys(results).length > 0) {
      const patch = { date, _syncUpdated: new Date().toISOString() };
      for (const [a, v] of Object.entries(results)) patch['rr' + a] = v;
      await db.collection('daily4').doc(date).set(patch, { merge: true });
    }
    return res.status(200).json({ date, results, errors: Object.keys(errors).length ? errors : undefined });
  } catch (e) {
    console.error('sync error:', e);
    return res.status(500).json({ error: e.message });
  }
}
