import { createHmac } from 'crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// 一次性授權流程（Partner Key 只存在 Vercel 環境變數，不會出現在網頁或原始碼）
//   GET  /api/auth?action=link&acct=E&redirect=<授權完成後回到的網址>  → { url }  蝦皮授權頁連結
//   POST /api/auth?action=exchange  body: { acct, code, shop_id }       → { ok, acct, shopId }  換 token 並存進資料庫

const ALLOWED_ORIGIN = 'https://muyocustomer.github.io';
const ALLOWED_REDIRECT_PREFIX = 'https://muyocustomer.github.io/kpi-tracker/';
const ACCTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const SHOPEE = 'https://partner.shopeemobile.com';

function initFirebase() {
  if (getApps().length > 0) return;
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}

function sign(partnerKey, baseStr) {
  return createHmac('sha256', partnerKey).update(baseStr).digest('hex');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const partnerId = parseInt(process.env.SHOPEE_PARTNER_ID);
  const partnerKey = process.env.SHOPEE_PARTNER_KEY;
  if (!partnerId || !partnerKey) return res.status(500).json({ error: '伺服器缺少 Partner 設定' });

  const action = req.query.action;

  try {
    if (action === 'link' && req.method === 'GET') {
      const { acct, redirect } = req.query;
      if (!ACCTS.includes(acct)) return res.status(400).json({ error: '帳號代號不正確' });
      if (!redirect || !String(redirect).startsWith(ALLOWED_REDIRECT_PREFIX)) {
        return res.status(400).json({ error: '不允許的跳轉網址' });
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const s = sign(partnerKey, `${partnerId}/api/v2/shop/auth_partner${timestamp}`);
      const url = `${SHOPEE}/api/v2/shop/auth_partner?partner_id=${partnerId}&timestamp=${timestamp}&sign=${s}&redirect=${encodeURIComponent(redirect)}`;
      return res.status(200).json({ url });
    }

    if (action === 'exchange' && req.method === 'POST') {
      const { acct, code, shop_id } = req.body || {};
      const shopId = Number(shop_id);
      if (!ACCTS.includes(acct)) return res.status(400).json({ error: '帳號代號不正確' });
      if (!code || !Number.isInteger(shopId) || shopId <= 0) return res.status(400).json({ error: '缺少 code 或 shop_id' });

      const timestamp = Math.floor(Date.now() / 1000);
      const s = sign(partnerKey, `${partnerId}/api/v2/auth/token/get${timestamp}`);
      const url = `${SHOPEE}/api/v2/auth/token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${s}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: String(code), shop_id: shopId, partner_id: partnerId }),
      });
      const data = await r.json();
      if (!data.access_token || !data.refresh_token) {
        // 只回傳蝦皮的錯誤訊息，不回傳任何 token
        return res.status(400).json({ error: data.message || data.error || '換取 token 失敗' });
      }

      initFirebase();
      await getFirestore().collection('shopee_tokens').doc('accounts').set(
        { [acct]: { shopId, accessToken: data.access_token, refreshToken: data.refresh_token, updatedAt: new Date().toISOString() } },
        { merge: true }
      );
      return res.status(200).json({ ok: true, acct, shopId });
    }

    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error('auth error:', e);
    return res.status(500).json({ error: e.message });
  }
}
